import { afterEach, describe, expect, it, mock } from "bun:test";
import { LifecycleRef } from "../container/lifecycle";
import { type InjectorFn, NodeToken } from "../api";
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
