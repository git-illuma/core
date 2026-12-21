import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { iInjectionNode } from "../context";
import type { iContextScanner } from "../plugins/context/types";
import type {
  iDiagnosticsModule,
  iDiagnosticsReport,
} from "../plugins/diagnostics/types";
import { Illuma } from "./global";

spyOn(console, "log").mockImplementation(() => {});

// Test subclass to expose protected methods
class TestPluginContainer extends Illuma {
  public static triggerReport(report: iDiagnosticsReport): void {
    Illuma.onReport(report);
  }

  public static resetPlugins(): void {
    (Illuma as unknown as { __resetPlugins: () => void }).__resetPlugins();
  }
}

describe("Illuma", () => {
  beforeEach(() => {
    TestPluginContainer.resetPlugins();
  });

  afterEach(() => {
    TestPluginContainer.resetPlugins();
  });

  describe("extendDiagnostics", () => {
    it("should register and call diagnostics module", () => {
      const mockModule: iDiagnosticsModule = {
        onReport: mock(),
      };

      Illuma.extendDiagnostics(mockModule);

      const report: iDiagnosticsReport = {
        totalNodes: 10,
        unusedNodes: [],
        bootstrapDuration: 50,
      };

      TestPluginContainer.triggerReport(report);

      expect(mockModule.onReport).toHaveBeenCalledWith(report);
    });

    it("should call multiple modules in order", () => {
      const callOrder: number[] = [];
      const mockModule1: iDiagnosticsModule = {
        onReport: mock(() => callOrder.push(1)),
      };
      const mockModule2: iDiagnosticsModule = {
        onReport: mock(() => callOrder.push(2)),
      };

      Illuma.extendDiagnostics(mockModule1);
      Illuma.extendDiagnostics(mockModule2);

      TestPluginContainer.triggerReport({
        totalNodes: 0,
        unusedNodes: [],
        bootstrapDuration: 0,
      });

      expect(callOrder).toEqual([1, 2]);
    });
  });

  describe("extendContextScanner", () => {
    it("should register context scanner", () => {
      const mockScanner: iContextScanner = {
        scan: mock(() => new Set<iInjectionNode<unknown>>()),
      };

      Illuma.extendContextScanner(mockScanner);

      const scanners = Illuma.contextScanners;
      expect(scanners).toHaveLength(1);
      expect(scanners[0]).toBe(mockScanner);
    });

    it("should register multiple scanners in order", () => {
      const mockScanner1: iContextScanner = {
        scan: mock(() => new Set<iInjectionNode<unknown>>()),
      };
      const mockScanner2: iContextScanner = {
        scan: mock(() => new Set<iInjectionNode<unknown>>()),
      };

      Illuma.extendContextScanner(mockScanner1);
      Illuma.extendContextScanner(mockScanner2);

      const scanners = Illuma.contextScanners;
      expect(scanners).toEqual([mockScanner1, mockScanner2]);
    });
  });

  describe("contextScanners", () => {
    it("should return readonly array", () => {
      const scanners = Illuma.contextScanners;
      expect(Array.isArray(scanners)).toBe(true);
    });
  });

  describe("setLogger", () => {
    it("should default to a console-backed logger", () => {
      expect(typeof Illuma.logger.log).toBe("function");
      expect(typeof Illuma.logger.warn).toBe("function");
      expect(typeof Illuma.logger.error).toBe("function");
    });

    it("should route output through the registered logger", () => {
      const log = mock();
      const warn = mock();
      const error = mock();

      Illuma.setLogger({ log, warn, error });

      Illuma.logger.log("a");
      Illuma.logger.warn("b");
      Illuma.logger.error("c");

      expect(log).toHaveBeenCalledWith("a");
      expect(warn).toHaveBeenCalledWith("b");
      expect(error).toHaveBeenCalledWith("c");
    });

    it("should restore the default logger when given null", () => {
      const log = mock();
      Illuma.setLogger({ log, warn: mock(), error: mock() });
      Illuma.setLogger(null);

      Illuma.logger.log("x");

      expect(log).not.toHaveBeenCalled();
    });
  });
});
