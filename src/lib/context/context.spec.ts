import { afterEach, describe, expect, it, vi } from "vitest";
import { NodeToken, nodeInject } from "../api";
import { LifecycleRef } from "../container/lifecycle";
import { InjectionError } from "../errors";
import { Illuma } from "../global";
import type { iContextScanner } from "../plugins/context/types";
import { InjectionContext } from "./context";
import type { iInjectionNode } from "./types";

describe("InjectionContext", () => {
  afterEach(() => {
    InjectionContext.closeAndReport();
  });

  describe("open", () => {
    it("should open context with injector", () => {
      const mockInjector = vi.fn();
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
      const mockInjector = vi.fn();
      const token = new NodeToken("test");

      InjectionContext.open(mockInjector);
      InjectionContext.addDep({ token, optional: false, self: false, skipSelf: false });
      InjectionContext.closeAndReport();

      expect(InjectionContext.contextOpen).toBe(false);
      expect(InjectionContext.injector).toBeNull();
      // biome-ignore lint/complexity/useLiteralKeys: Checking against original set ref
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
      // biome-ignore lint/complexity/useLiteralKeys: Checking against original set ref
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
        // biome-ignore lint/correctness/noUnreachable: Obvious example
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
      const add = vi.spyOn(InjectionContext, "addDep");
      try {
        InjectionContext.open(() => 1);
        nodeInject(token);
        InjectionContext.instantiate(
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
      const mockInjector = vi.fn();
      const factory = () => "result";

      const result = InjectionContext.instantiate(factory, mockInjector);

      expect(result).toBe("result");
      expect(InjectionContext.contextOpen).toBe(false);
    });

    it("should make injector available during factory execution", () => {
      const mockInjector = vi.fn();
      let injectorDuringExecution: unknown = null;

      const factory = () => {
        injectorDuringExecution = InjectionContext.injector;
        return "result";
      };

      InjectionContext.instantiate(factory, mockInjector);

      expect(injectorDuringExecution).toBe(mockInjector);
    });

    it("should close context even if factory throws", () => {
      const mockInjector = vi.fn();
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
    it("drops direct injections from a failed scanner without losing factory records", () => {
      const dep = new NodeToken<number>("factory");
      const stray = new NodeToken<number>("failed scanner");
      const logger = vi.spyOn(Illuma.logger, "error").mockImplementation(() => {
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
        expect(logger).toHaveBeenCalledOnce();
      } finally {
        logger.mockRestore();
        (Illuma as unknown as { __resetPlugins: () => void }).__resetPlugins();
      }
    });

    it("restores the caller after a teardown abandons a nested context", () => {
      const dep = new NodeToken<number>("outer");
      const logger = vi.spyOn(Illuma.logger, "error").mockImplementation(() => {});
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
        expect(logger).toHaveBeenCalledOnce();
      } finally {
        logger.mockRestore();
      }
    });

    it("keeps factory records and isolates a scanner that leaves a context open", () => {
      const dep = new NodeToken<number>("factory");
      const stray = new NodeToken<number>("stray");
      const extra = new NodeToken<number>("next scanner");
      const logger = vi.spyOn(Illuma.logger, "error").mockImplementation(() => {});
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
        expect(logger).toHaveBeenCalledOnce();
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
