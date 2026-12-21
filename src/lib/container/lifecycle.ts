import { NodeToken } from "../api/token";
import { InjectionError } from "../errors";
import { Illuma } from "../global/global";

type Hook = () => void;
type Registration = { hooks: Set<Hook>; callback: Hook; cancelled: boolean };

const LIFECYCLE_REF_TOKEN_KEY = Symbol.for("@illuma/core/LifecycleRefToken");

type iLifecycleGlobalThis = typeof globalThis & {
  [LIFECYCLE_REF_TOKEN_KEY]?: NodeToken<LifecycleRefImpl>;
};

const lcrGlobal = globalThis as iLifecycleGlobalThis;

/** @internal Snapshot of every lifecycle hook registration. */
interface iLifecycleHookSnapshot {
  bootstrap: Set<() => void>;
  bootstrapChild: Set<() => void>;
  destroy: Set<() => void>;
  destroyChild: Set<() => void>;
}

/** @internal */
export class LifecycleRefImpl {
  private readonly _destroyCallbacks = new Set<() => void>();
  private readonly _destroyChildCallbacks = new Set<() => void>();

  private readonly _bootstrapCallbacks = new Set<() => void>();
  private readonly _bootstrapChildCallbacks = new Set<() => void>();

  private _destroyed = false;
  private _attempt?: Registration[];

  private _register(hooks: Set<Hook>, callback: Hook): () => void {
    const added =
      this._attempt && !hooks.has(callback)
        ? { hooks, callback, cancelled: false }
        : undefined;
    if (added) this._attempt?.push(added);
    hooks.add(callback);
    return () => {
      // A nested lookup may later register the same function in its own right.
      if (added?.cancelled) return;
      if (added) added.cancelled = true;
      hooks.delete(callback);
    };
  }

  /** @internal A nested get() commits its own hooks even if its caller fails. */
  public runFactory<T>(factory: () => T): T {
    const outer = this._attempt;
    const added: Registration[] = [];
    this._attempt = added;
    try {
      return factory();
    } catch (error) {
      this._attempt = undefined;
      const children: Hook[] = [];
      const cleanup: Hook[] = [];
      for (let i = added.length - 1; i >= 0; i--) {
        const registration = added[i];
        const { hooks, callback } = registration;
        if (registration.cancelled || !hooks.delete(callback)) continue;
        registration.cancelled = true;
        if (hooks === this._destroyChildCallbacks) children.push(callback);
        if (hooks === this._destroyCallbacks) cleanup.push(callback);
      }
      this._reportCleanupErrors("factory", this._runGuarded([children, cleanup]));
      throw error;
    } finally {
      this._attempt = outer;
    }
  }

  private _reportCleanupErrors(phase: string, errors: unknown[]): void {
    if (!errors.length) return;
    try {
      Illuma.logger.error(`[Illuma] Cleanup during ${phase} rollback failed`, ...errors);
    } catch {
      // A custom logger must not mask the original failure.
    }
  }

  /**
   * Indicates whether the container that owns this references has already been destroyed.
   * If true, no further dependencies can be resolved, and existing providers are cleared.
   */
  public get destroyed(): boolean {
    return this._destroyed;
  }

  /**
   * Registers a callback to be executed after the container has completed its bootstrap process.
   * This is useful for performing any setup that requires the container to be fully initialized.
   * @param callback The function to execute after bootstrap
   * @returns An unsubscribe function. Calling it unregisters the callback.
   */
  public afterBootstrap(callback: () => void): () => void {
    return this._register(this._bootstrapCallbacks, callback);
  }

  /**
   * @internal
   * Registers a hook specifically intended for the phase when child containers are bootstrapped.
   * Runs after the standard afterBootstrap hooks.
   * @param callback The function to execute during the child-bootstrap phase
   * @returns An unsubscribe function. Calling it unregisters the callback.
   */
  public onChildBootstrap(callback: () => void): () => void {
    return this._register(this._bootstrapChildCallbacks, callback);
  }

  /**
   * @internal
   * Executes all registered afterBootstrap hooks in order of registration.
   * Should be called by the container after the bootstrap process is complete.
   */
  public runBootstrapHooks(): void {
    // Isolate each hook so one throwing callback cannot strand sibling children;
    // surface the first error after all have run. Snapshot so a hook that
    // registers or clears callbacks cannot disturb the walk.
    const errors = this._runGuarded([
      Array.from(this._bootstrapCallbacks),
      Array.from(this._bootstrapChildCallbacks),
    ]);

    if (errors.length) throw errors[0];
  }

  /**
   * Runs every callback in each group, isolating throws, and returns the
   * collected errors (empty if none threw). Groups run in the order given.
   */
  private _runGuarded(groups: Hook[][]): unknown[] {
    const errors: unknown[] = [];
    // The groups are snapshots. Avoid retaining two iterators on the stack
    // at every level of a nested destroy cascade.
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      for (let j = 0; j < group.length; j++) {
        const cb = group[j];
        try {
          if (this instanceof ScanLifecycle) this.invoke(cb);
          else cb();
        } catch (e) {
          errors.push(e);
        }
      }
    }
    return errors;
  }

  /**
   * @internal
   * Save the registrations that must survive a failed bootstrap attempt.
   */
  public snapshotHooks(): iLifecycleHookSnapshot {
    return {
      bootstrap: new Set(this._bootstrapCallbacks),
      bootstrapChild: new Set(this._bootstrapChildCallbacks),
      destroy: new Set(this._destroyCallbacks),
      destroyChild: new Set(this._destroyChildCallbacks),
    };
  }

  /** @internal Unwind only the resources acquired by a failed bootstrap. */
  public rollbackHooks(snapshot: iLifecycleHookSnapshot): void {
    const children = Array.from(this._destroyChildCallbacks).filter(
      (cb) => !snapshot.destroyChild.has(cb),
    );
    const cleanup = Array.from(this._destroyCallbacks).filter(
      (cb) => !snapshot.destroy.has(cb),
    );
    // Detach the failed attempt before calling user code. A child can
    // unsubscribe itself and a cleanup failure must not strand later hooks.
    this._restore(this._bootstrapCallbacks, snapshot.bootstrap);
    this._restore(this._bootstrapChildCallbacks, snapshot.bootstrapChild);
    this._restore(this._destroyCallbacks, snapshot.destroy);
    this._restore(this._destroyChildCallbacks, snapshot.destroyChild);
    this._reportCleanupErrors(
      "bootstrap",
      this._runGuarded([children.reverse(), cleanup.reverse()]),
    );
  }

  private _restore(target: Set<() => void>, snapshot: Set<() => void>): void {
    target.clear();
    for (const cb of snapshot) target.add(cb);
  }

  /**
   * Registers a cleanup callback that will be executed when the container is being destroyed.
   * Execution happens bottom-up, in reverse order of registration.
   *
   * @param callback The function to execute before the container is destroyed
   * @returns An unsubscribe function. Calling it unregisters the callback.
   */
  public beforeDestroy(callback: () => void): () => void {
    return this._register(this._destroyCallbacks, callback);
  }

  /**
   * @internal
   * Registers a hook specifically intended for the phase when child containers are destroyed.
   * Runs before the standard beforeDestroy hooks.
   *
   * @param callback The function to execute during the child-destruction phase
   * @returns An unsubscribe function
   */
  public onChildDestroy(callback: () => void): () => void {
    return this._register(this._destroyChildCallbacks, callback);
  }

  /**
   * @internal
   * Cascades the destruction process through registered hooks and marks the reference as destroyed.
   * Will throw an InjectionError if already destroyed.
   */
  public destroy(): void {
    if (this._destroyed) throw InjectionError.destroyed();
    // Mark destroyed before running hooks so a hook that (re-entrantly) checks
    // `destroyed` observes true; a guarded re-entrant destroy is a safe no-op
    // instead of recursing infinitely.
    this._destroyed = true;

    // Guard each hook so one throwing callback cannot strand sibling children
    // or abort the cascade; surface the first error after every hook has run.
    const errors = this._runGuarded([
      Array.from(this._destroyChildCallbacks).reverse(),
      Array.from(this._destroyCallbacks).reverse(),
    ]);

    this._bootstrapCallbacks.clear();
    this._bootstrapChildCallbacks.clear();
    this._destroyChildCallbacks.clear();
    this._destroyCallbacks.clear();

    if (errors.length) throw errors[0];
  }
}

/** @internal Only dry-run hooks need to isolate the caller's injection context. */
export class ScanLifecycle extends LifecycleRefImpl {
  constructor(readonly invoke: (callback: Hook) => void) {
    super();
  }
}

if (!lcrGlobal[LIFECYCLE_REF_TOKEN_KEY]) {
  lcrGlobal[LIFECYCLE_REF_TOKEN_KEY] = new NodeToken<LifecycleRefImpl>("LifecycleRef");
}

/**
 * A token representing the lifecycle reference for the current container.
 * This can be injected to register hooks for bootstrap and destruction phases.
 */
export const LifecycleRef: NodeToken<LifecycleRefImpl> =
  lcrGlobal[LIFECYCLE_REF_TOKEN_KEY];
