import { afterEach, describe, expect, it, mock } from "bun:test";
import { NodeContainer } from "../container/container";
import { now } from "./clock";

describe("now()", () => {
  const original = globalThis.performance;

  afterEach(() => {
    globalThis.performance = original;
  });

  it("reports a time", () => {
    expect(typeof now()).toBe("number");
    expect(now()).toBeGreaterThan(0);
  });

  it("falls back to Date.now() on an engine without `performance`", () => {
    Object.assign(globalThis, { performance: undefined });

    expect(typeof now()).toBe("number");
    expect(now()).toBeGreaterThan(0);
  });

  it("lets a container bootstrap without the `performance` global", () => {
    Object.assign(globalThis, { performance: undefined });

    const container = new NodeContainer({ measurePerformance: true });
    expect(() => container.bootstrap()).not.toThrow();
    expect(container.bootstrapped).toBe(true);
  });

  it("still uses `performance` when the engine provides it", () => {
    const spy = mock(() => 123.5);
    Object.assign(globalThis, { performance: { now: spy } });

    const container = new NodeContainer();
    container.bootstrap();

    expect(spy).toHaveBeenCalled();
  });
});
