import { SHAPE_SHIFTER } from "../api/proxy";
import type { InjectorFn } from "../api/types";
import { LifecycleRef, LifecycleRefImpl } from "../container/lifecycle";
import { InjectionError } from "../errors";
import { Illuma } from "../global/global";
import type { iContextScanner } from "../plugins/context/types";
import type { iInjectionNode } from "./types";

const RUNTIME_FRAME = Symbol.for("@illuma/core/RuntimeInjectionFrame");

interface iInjectionContextFrame {
  contextOpen: boolean;
  injector: InjectorFn | null;
  calls: Set<iInjectionNode<any>> & { [RUNTIME_FRAME]?: boolean };
}

interface iInjectionContextState extends iInjectionContextFrame {
  stack: iInjectionContextFrame[];
}

// Share the active frames so injections from another bundle see our factory.
// Keep the scanner local: a previously loaded version may lack scan teardown.
const INJECTION_CONTEXT_STATE_KEY = Symbol.for("@illuma/core/InjectionContextState");

type iInjectionContextGlobalThis = typeof globalThis & {
  [INJECTION_CONTEXT_STATE_KEY]?: iInjectionContextState;
};

const contextGlobal = globalThis as iInjectionContextGlobalThis;

if (!contextGlobal[INJECTION_CONTEXT_STATE_KEY]) {
  contextGlobal[INJECTION_CONTEXT_STATE_KEY] = {
    contextOpen: false,
    injector: null,
    calls: new Set<iInjectionNode<any>>(),
    stack: [],
  };
}

const injectionContextState = contextGlobal[INJECTION_CONTEXT_STATE_KEY];
// Backfill if state was created by an older version of @illuma/core sharing
// the same globalThis (npm + jsr, dual-installs, etc.)
if (injectionContextState.stack === undefined || injectionContextState.stack === null) {
  injectionContextState.stack = [];
}

/**
 * Internal context manager for tracking dependency injections during factory execution.
 * This class manages the injection context lifecycle and tracks all injection calls.
 *
 * @internal
 */
abstract class InjectionContextBase {
  public static get contextOpen(): boolean {
    return injectionContextState.contextOpen;
  }

  private static set contextOpen(value: boolean) {
    injectionContextState.contextOpen = value;
  }

  public static get injector(): InjectorFn | null {
    return injectionContextState.injector;
  }

  private static set injector(value: InjectorFn | null) {
    injectionContextState.injector = value;
  }

  protected static get _calls(): Set<iInjectionNode<any>> {
    return injectionContextState.calls;
  }

  protected static get _scanners(): readonly iContextScanner[] {
    return Illuma.contextScanners;
  }

  /**
   * Adds a dependency to the current injection context.
   * Called by `nodeInject` when a dependency is requested.
   *
   * @param node - The injection node representing the dependency
   * @throws {InjectionError} If called outside of an active injection context
   */
  public static addDep(node: iInjectionNode<any>): void {
    if (!InjectionContextBase.contextOpen) {
      throw InjectionError.calledUtilsOutsideContext();
    }

    InjectionContextBase._calls.add(node);
  }

  /**
   * Opens a new injection context, suspending the current one.
   * The previous context (open flag, injector, and collected calls) is pushed
   * onto a stack and restored by the matching {@link close}, so a factory that
   * triggers a nested instantiation/scan does not clobber its outer context.
   *
   * @param injector - Optional injector function to use for resolving dependencies
   */
  public static open(injector?: InjectorFn): void {
    injectionContextState.stack.push({
      contextOpen: injectionContextState.contextOpen,
      injector: injectionContextState.injector,
      calls: injectionContextState.calls,
    });

    injectionContextState.contextOpen = true;
    injectionContextState.injector = injector || null;
    injectionContextState.calls = new Set<iInjectionNode<any>>();
  }

  /**
   * Scans a factory function for dependencies and puts them into the target set.
   * Executes the factory in a dry-run mode to capture `nodeInject` calls.
   * Also runs registered context scanners.
   *
   * @param factory - The factory function to scan
   * @param target - The set to populate with detected injection nodes
   */
  public static scanInto(factory: any, target: Set<iInjectionNode<any>>): void {
    if (typeof factory !== "function") return;

    // The dry run executes the factory body for real, so a constructor that
    // reaches outside the container — subscribing to something module-scoped,
    // say — leaves that subscription behind. Resolving `LifecycleRef` to the
    // shape-shifter meant the documented `beforeDestroy` escape hatch silently
    // registered nothing, so even correct code could not undo it. Hand out a
    // scratch lifecycle instead; every other token stays a shape-shifter.
    let scratch: LifecycleRefImpl | undefined;

    const outerDepth = injectionContextState.stack.length;
    const scanInjector: InjectorFn = (token) => {
      if (token !== LifecycleRef) return SHAPE_SHIFTER;
      scratch ??= new ScanLifecycle();
      return scratch;
    };
    InjectionContextBase.open(scanInjector);
    const calls = InjectionContextBase._calls;

    // close() must run on every path: a throwing context scanner would
    // otherwise orphan the frame opened above and leave the context corrupted
    // for every subsequent instantiation sharing this globalThis state.
    try {
      try {
        factory();
      } catch {
        // No-op: dry-run, unresolved injections are expected here
      } finally {
        closeToDepth(outerDepth + 1);
      }

      for (const scanner of InjectionContextBase._scanners) {
        // Commit a scanner's direct nodeInject calls only if it completes.
        InjectionContextBase.open(scanInjector);
        const direct = InjectionContextBase._calls;
        // A plugin may call close() without a matching open(). Keep the
        // factory and its callers off the stack visible to the plugin.
        const suspended = injectionContextState.stack;
        injectionContextState.stack = [];
        try {
          const scanned = scanner.scan(factory);
          for (const node of scanned) direct.add(node);
          for (const node of direct) calls.add(node);
        } catch (err) {
          // A misbehaving scanner must not break provide() or corrupt the
          // shared context, but the error must not vanish silently.
          reportScanError(
            "[Illuma] A context scanner threw during dependency scan; its injections were skipped:",
            err,
          );
        } finally {
          // Discard any abandoned plugin frames and restore the factory.
          injectionContextState.stack = suspended;
          InjectionContextBase.close();
        }
      }

      for (const call of calls) target.add(call);
    } finally {
      closeToDepth(outerDepth);

      // The instance this scan built is discarded the moment it ends, so its
      // teardown has to run now: nothing will ever be able to run it later.
      // Closed first, so a hook that injects sees the outer context restored.
      if (scratch) {
        try {
          scratch.destroy();
        } catch (err) {
          reportScanError(
            "[Illuma] A teardown hook registered during a dependency scan threw:",
            err,
          );
        } finally {
          closeToDepth(outerDepth);
        }
      }
    }
  }

  /**
   * Scans a factory function for dependencies and returns a set of injection nodes.
   *
   * @param factory - The factory function to scan
   * @returns A set of injection nodes detected during the scan
   */
  public static scan(factory: any): Set<iInjectionNode<any>> {
    const deps = new Set<iInjectionNode<any>>();
    InjectionContextBase.scanInto(factory, deps);
    return deps;
  }

  /**
   * Instantiates a value using a factory function within an injection context.
   *
   * @template T - The type of the value being instantiated
   * @param factory - The factory function to execute
   * @param injector - The injector function to resolve dependencies
   * @returns The instantiated value
   */
  public static instantiate<T>(factory: () => T, injector: InjectorFn): T {
    const outerDepth = injectionContextState.stack.length;
    InjectionContextBase.open(injector);
    // Only scans and explicit open()/closeAndReport() consume the records.
    // Keep the flag on the frame's set so even older bundles restore it when
    // popping a nested context. Their addDep still sees a normal Set.
    injectionContextState.calls[RUNTIME_FRAME] = true;

    try {
      return factory();
    } finally {
      closeToDepth(outerDepth);
    }
  }

  /**
   * Closes the current injection context, restoring the one suspended by the
   * matching {@link open}. Falls back to a fully-closed state when there is no
   * outer context to restore.
   */
  public static close(): void {
    const previous = injectionContextState.stack.pop();
    if (previous) {
      injectionContextState.contextOpen = previous.contextOpen;
      injectionContextState.injector = previous.injector;
      injectionContextState.calls = previous.calls;
      return;
    }

    injectionContextState.contextOpen = false;
    injectionContextState.injector = null;
    injectionContextState.calls = new Set<iInjectionNode<any>>();
  }

  /**
   * Closes current injection context and returns the set of injection nodes
   * that were called during the context.
   * @returns A set of injection nodes that were called during the context
   */
  public static closeAndReport(): Set<iInjectionNode<any>> {
    const calls = new Set(InjectionContextBase._calls);
    InjectionContextBase.close();
    return calls;
  }
}

function closeToDepth(depth: number): void {
  while (injectionContextState.stack.length > depth) InjectionContextBase.close();
}

// A failed dry-run cleanup can leave an injection frame open. Restore the
// caller before the next hook runs, even when both belong to the same scan.
class ScanLifecycle extends LifecycleRefImpl {
  protected override _invokeHook(callback: () => void): void {
    const depth = injectionContextState.stack.length;
    try {
      callback();
    } finally {
      closeToDepth(depth);
    }
  }
}

function reportScanError(message: string, error: unknown): void {
  try {
    Illuma.logger.error(message, error);
  } catch {
    // A throwing custom logger must not turn a recoverable scan error into a failed provide().
  }
}

/**
 * Global context manager for tracking dependency injections during factory execution.
 * This class manages the injection context lifecycle and tracks all injection calls.
 *
 * @example
 * ```typescript
 * // Scanning a factory for dependencies
 * const deps = InjectionContext.scan(() => {
 *   const logger = nodeInject(LoggerToken);
 *   const config = nodeInject(ConfigToken);
 * });
 *
 * // Instantiating a value with an injector
 * const instance = InjectionContext.instantiate(() => new MyClass(nodeInject(Dep1), nodeInject(Dep2)), myInjector);
 * ```
 */
export const InjectionContext: typeof InjectionContextBase = InjectionContextBase;

/** @internal */
export function shouldRecordInjection(): boolean {
  return !injectionContextState.calls[RUNTIME_FRAME];
}
