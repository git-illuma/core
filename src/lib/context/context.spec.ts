import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { type InjectorFn, NodeToken, nodeInject } from "../api";
import { LifecycleRef } from "../container/lifecycle";
import { InjectionError } from "../errors";
import { Illuma } from "../global";
import type { iContextScanner } from "../plugins/context/types";
import { InjectionContext, instantiateProvider } from "./context";
import type { iInjectionNode } from "./types";

describe("InjectionContext", () => {
  afterEach(() => {
    InjectionContext.closeAndReport();
  });

  describe("open", () => {
    it("preserves the context receiver of a custom injector", () => {
      const token = new NodeToken<boolean>("receiver");
      InjectionContext.open(function (this: unknown) {
        return this === InjectionContext;
      });
      expect(nodeInject(token)).toBe(true);
    });

    it("should open context with injector", () => {
      const mockInjector = mock();
      InjectionContext.open(mockInjector);

      expect(InjectionContext.contextOpen).toBe(true);
      expect(InjectionContext.injector).toBe(mockInjector);
    });

    it("should reset state when reopening", () => {
      const token = new NodeToken("test");

      InjectionContext.open();
      InjectionContext.addDep({ token, optional: false, self: false, skipSelf: false });

      InjectionContext.open();
      expect(InjectionContext.closeAndReport().size).toBe(0);
    });
  });

  describe("close", () => {
    it("should close context and reset state", () => {
      const mockInjector = mock();
      const token = new NodeToken("test");

      InjectionContext.open(mockInjector);
      InjectionContext.addDep({ token, optional: false, self: false, skipSelf: false });
      InjectionContext.closeAndReport();

      expect(InjectionContext.contextOpen).toBe(false);
      expect(InjectionContext.injector).toBeNull();
      expect(InjectionContext["_calls"].size).toBe(0);
    });
  });

  describe("getCalls", () => {
    it("should return copy of calls when context is open", () => {
      const token = new NodeToken("test");
      const node: iInjectionNode<unknown> = {
        token,
        optional: false,
        self: false,
        skipSelf: false,
      };

      InjectionContext.open();
      InjectionContext.addDep(node);

      const calls = InjectionContext.closeAndReport();

      expect(calls.size).toBe(1);
      expect(calls.has(node)).toBe(true);
      expect(calls).not.toBe(InjectionContext["_calls"]);
    });

    it("should throw error when context is not open", () => {
      const node = {
        token: new NodeToken("test"),
        optional: false,
        self: false,
        skipSelf: false,
      };
      expect(() => InjectionContext.addDep(node)).toThrow(
        InjectionError.calledUtilsOutsideContext(),
      );
    });
  });

  describe("scan", () => {
    it("keeps injections made by a scanInto collector out of the result", () => {
      const token = new NodeToken<number>("factory");
      const reporter = new NodeToken<number>("reporter");
      const target = new (class extends Set<iInjectionNode<unknown>> {
        override add(record: iInjectionNode<unknown>): this {
          if (!this.size) nodeInject(reporter);
          return super.add(record);
        }
      })();
      InjectionContext.open(() => 1);
      InjectionContext.scanInto(() => nodeInject(token), target);
      expect(Array.from(target, (call) => call.token)).toEqual([token]);
      expect(InjectionContext.closeAndReport().size).toBe(0);
    });

    it("keeps a throwing scanInto target inside the scan and restores its caller", () => {
      const token = new NodeToken<number>("caller");
      const failure = new Error("collector failed");
      let scanInjector: InjectorFn | null = null;
      let targetInjector: InjectorFn | null = null;
      const target = new (class extends Set<iInjectionNode<unknown>> {
        override add(): this {
          targetInjector = InjectionContext.injector;
          InjectionContext.open(() => 88);
          throw failure;
        }
      })();
      InjectionContext.open(() => 11);
      expect(() =>
        InjectionContext.scanInto(() => {
          scanInjector = InjectionContext.injector;
          nodeInject(token);
        }, target),
      ).toThrow(failure);
      expect(targetInjector).toBe(scanInjector);
      expect(nodeInject(token)).toBe(11);
      expect(InjectionContext.closeAndReport().size).toBe(1);
      expect(InjectionContext.contextOpen).toBe(false);
    });

    it("preserves cleanup deduplication and unsubscribe during a dry run", () => {
      const cleanup = mock();
      const cancelled = mock();
      InjectionContext.scan(() => {
        const lifecycle = nodeInject(LifecycleRef);
        lifecycle.beforeDestroy(cleanup);
        lifecycle.beforeDestroy(cleanup);
        lifecycle.onChildDestroy(cleanup);
        lifecycle.beforeDestroy(cancelled);
        lifecycle.beforeDestroy(cancelled)();
      });
      expect(cleanup).toHaveBeenCalledTimes(2);
      expect(cancelled).not.toHaveBeenCalled();
    });

    it("returns a destroyed lifecycle on the first lookup after a scan", () => {
      let saved!: InjectorFn;
      InjectionContext.scan(() => {
        saved = InjectionContext.injector!;
      });
      const lifecycle = saved(LifecycleRef);
      expect(lifecycle.destroyed).toBe(true);
      expect(saved(LifecycleRef)).toBe(lifecycle);
    });

    it("should scan factory and return injection calls", () => {
      const token1 = new NodeToken("token1");
      const token2 = new NodeToken("token2");

      const node1 = { token: token1, optional: false, self: false, skipSelf: false };
      const node2 = { token: token2, optional: false, self: false, skipSelf: false };

      const factory = () => {
        InjectionContext.addDep(node1);
        InjectionContext.addDep(node2);
      };

      const injections = InjectionContext.scan(factory);

      expect(injections.size).toBe(2);
      expect(injections.has(node1)).toBe(true);
      expect(injections.has(node2)).toBe(true);
      expect(InjectionContext.contextOpen).toBe(false);
    });

    it("should handle factory errors gracefully", () => {
      const token = new NodeToken("test");
      const token2 = new NodeToken("other");

      const node = { token, optional: false, self: false, skipSelf: false };
      const node2 = { token: token2, optional: false, self: false, skipSelf: false };

      const factory = () => {
        InjectionContext.addDep(node);
        throw new Error("Factory error");
        InjectionContext.addDep(node2);
      };

      const injections = InjectionContext.scan(factory);

      expect(injections.size).toBe(1);
      expect(InjectionContext.contextOpen).toBe(false);
    });

    it("should return empty set for non-function", () => {
      expect(InjectionContext.scan("not a function" as unknown as () => void).size).toBe(
        0,
      );
      expect(InjectionContext.scan(null as unknown as () => void).size).toBe(0);
    });
  });

  describe("instantiate", () => {
    it("reports injections when the public factory closes its own context", () => {
      const token = new NodeToken<number>("reported");
      InjectionContext.open(() => 1);
      const calls = InjectionContext.instantiate(
        () => {
          nodeInject(token);
          return InjectionContext.closeAndReport();
        },
        () => 2,
      );
      expect(Array.from(calls, (call) => call.token)).toEqual([token]);
      expect(nodeInject(token)).toBe(1);
      expect(InjectionContext.closeAndReport().size).toBe(1);
    });

    it("restores the caller if a factory abandons a nested context", () => {
      const token = new NodeToken<number>("outer");
      InjectionContext.open(() => 1);
      expect(() =>
        InjectionContext.instantiate(
          () => {
            InjectionContext.open();
            throw new Error("nested failure");
          },
          () => 2,
        ),
      ).toThrow("nested failure");
      expect(nodeInject(token)).toBe(1);
      expect(InjectionContext.closeAndReport().size).toBe(1);
      expect(InjectionContext.contextOpen).toBe(false);
    });

    it("keeps nested scans and explicit reports independent of runtime injections", () => {
      const token = new NodeToken<number>("nested");
      const add = spyOn(InjectionContext, "addDep");
      try {
        InjectionContext.open(() => 1);
        nodeInject(token);
        instantiateProvider(
          () => {
            expect(nodeInject(token)).toBe(2);
            expect(InjectionContext.scan(() => nodeInject(token)).size).toBe(1);
            expect(nodeInject(token)).toBe(2);
          },
          () => 2,
        );
        expect(nodeInject(token)).toBe(1);
        expect(InjectionContext.closeAndReport().size).toBe(2);
        expect(add).toHaveBeenCalledTimes(3);
      } finally {
        add.mockRestore();
      }
    });

    it("should instantiate factory with injector and return result", () => {
      const mockInjector = mock();
      const factory = () => "result";

      const result = InjectionContext.instantiate(factory, mockInjector);

      expect(result).toBe("result");
      expect(InjectionContext.contextOpen).toBe(false);
    });

    it("should make injector available during factory execution", () => {
      const mockInjector = mock();
      let injectorDuringExecution: unknown = null;

      const factory = () => {
        injectorDuringExecution = InjectionContext.injector;
        return "result";
      };

      InjectionContext.instantiate(factory, mockInjector);

      expect(injectorDuringExecution).toBe(mockInjector);
    });

    it("should close context even if factory throws", () => {
      const mockInjector = mock();
      const factory = () => {
        throw new Error("Factory error");
      };

      expect(() => {
        InjectionContext.instantiate(factory, mockInjector);
      }).toThrow("Factory error");

      expect(InjectionContext.contextOpen).toBe(false);
    });
  });

  describe("InjectionContext scanners", () => {
    it.each(["cleanup", "logger"])(
      "restores a caller whose frame a %s callback replaces at the same depth",
      (source) => {
        const token = new NodeToken<number>("caller");
        const observed: number[] = [];
        function replaceFrame() {
          InjectionContext.closeAndReport();
          InjectionContext.open(() => 3);
        }
        const logger = spyOn(Illuma.logger, "error").mockImplementation(() => {
          if (source === "logger") replaceFrame();
          throw new Error("logger failed");
        });
        InjectionContext.open(() => 1);
        try {
          InjectionContext.scan(() => {
            const lifecycle = nodeInject(LifecycleRef);
            lifecycle.beforeDestroy(() => observed.push(nodeInject(token)));
            lifecycle.beforeDestroy(() => {
              if (source === "cleanup") replaceFrame();
              throw new Error("cleanup failed");
            });
          });
          observed.push(nodeInject(token));
          expect(observed).toEqual([1, 1]);
          expect(logger).toHaveBeenCalledTimes(1);
          expect(InjectionContext.closeAndReport().size).toBe(2);
        } finally {
          logger.mockRestore();
        }
      },
    );

    it("keeps a scanner that closes its frame from writing into the factory scan", () => {
      const dep = new NodeToken<number>("factory");
      const stray = new NodeToken<number>("scanner");
      const logger = spyOn(Illuma.logger, "error").mockImplementation(() => {});
      Illuma.extendContextScanner({
        scan() {
          InjectionContext.closeAndReport();
          nodeInject(stray);
          throw new Error("failed scanner");
        },
      });
      try {
        InjectionContext.open(() => 1);
        const calls = InjectionContext.scan(() => nodeInject(dep));
        expect(Array.from(calls, (call) => call.token)).toEqual([dep]);
        expect(nodeInject(dep)).toBe(1);
        expect(InjectionContext.closeAndReport().size).toBe(1);
        expect(logger).toHaveBeenCalledTimes(1);
      } finally {
        logger.mockRestore();
        (Illuma as unknown as { __resetPlugins: () => void }).__resetPlugins();
      }
    });

    it("restores the outer injector between scratch cleanup hooks", () => {
      const dep = new NodeToken<number>("outer");
      const logger = spyOn(Illuma.logger, "error").mockImplementation(() => {});
      const observed: number[] = [];
      try {
        InjectionContext.instantiate(
          () => {
            InjectionContext.scan(() => {
              const lifecycle = nodeInject(LifecycleRef);
              lifecycle.beforeDestroy(() => observed.push(nodeInject(dep)));
              lifecycle.beforeDestroy(() => {
                InjectionContext.open(() => 2);
                throw new Error("hook failed");
              });
            });
            observed.push(nodeInject(dep));
          },
          () => 1,
        );
        expect(observed).toEqual([1, 1]);
        expect(logger).toHaveBeenCalledTimes(1);
      } finally {
        logger.mockRestore();
      }
    });

    it("drops direct injections from a failed scanner without losing factory records", () => {
      const dep = new NodeToken<number>("factory");
      const stray = new NodeToken<number>("failed scanner");
      const logger = spyOn(Illuma.logger, "error").mockImplementation(() => {
        throw new Error("custom logger failed");
      });
      Illuma.extendContextScanner({
        scan() {
          nodeInject(stray);
          throw new Error("failed plugin");
        },
      });
      try {
        const calls = InjectionContext.scan(() => nodeInject(dep));
        expect(Array.from(calls, (call) => call.token)).toEqual([dep]);
        expect(logger).toHaveBeenCalledTimes(1);
      } finally {
        logger.mockRestore();
        (Illuma as unknown as { __resetPlugins: () => void }).__resetPlugins();
      }
    });

    it("restores the caller after a teardown abandons a nested context", () => {
      const dep = new NodeToken<number>("outer");
      const logger = spyOn(Illuma.logger, "error").mockImplementation(() => {});
      try {
        InjectionContext.instantiate(
          () => {
            InjectionContext.scan(() => {
              nodeInject(LifecycleRef).beforeDestroy(() => {
                InjectionContext.open(() => 2);
                throw new Error("hook failed");
              });
            });
            expect(nodeInject(dep)).toBe(1);
          },
          () => 1,
        );
        expect(logger).toHaveBeenCalledTimes(1);
      } finally {
        logger.mockRestore();
      }
    });

    it("keeps factory records and isolates a scanner that leaves a context open", () => {
      const dep = new NodeToken<number>("factory");
      const stray = new NodeToken<number>("stray");
      const extra = new NodeToken<number>("next scanner");
      const logger = spyOn(Illuma.logger, "error").mockImplementation(() => {});
      Illuma.extendContextScanner({
        scan() {
          InjectionContext.open(() => 42);
          nodeInject(stray);
          throw new Error("scanner failed");
        },
      });
      Illuma.extendContextScanner({
        scan() {
          nodeInject(extra);
          return new Set();
        },
      });
      try {
        const calls = InjectionContext.scan(() => nodeInject(dep));
        expect(Array.from(calls, (call) => call.token)).toEqual([dep, extra]);
        expect(logger).toHaveBeenCalledTimes(1);
      } finally {
        logger.mockRestore();
        (Illuma as unknown as { __resetPlugins: () => void }).__resetPlugins();
      }
    });

    it("should utilize context scanners if available", () => {
      const testScanner: iContextScanner = {
        scan: (factory: any) => {
          if (factory.name === "testFactory") {
            return new Set([
              {
                token: new NodeToken("scanned_dep"),
                optional: false,
                self: false,
                skipSelf: false,
              },
            ]);
          }

          return new Set();
        },
      };

      Illuma.extendContextScanner(testScanner);

      function testFactory() {
        // no-op
      }

      const target = new Set<iInjectionNode<unknown>>();
      InjectionContext.scanInto(testFactory, target);

      expect(target.size).toBe(1);
      expect(Array.from(target)[0].token.name).toBe("scanned_dep");

      (Illuma as unknown as { __resetPlugins: () => void }).__resetPlugins();
    });
  });
});
