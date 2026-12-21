import { nodeInject } from "../api/injection";
import type { MultiNodeToken, NodeToken } from "../api/token";
import { extractToken } from "../api/token-utils";
import { NodeContainer } from "../container";
import { LifecycleRef } from "../container/lifecycle";
import { InjectionError } from "../errors";
import { Illuma } from "../global/global";
import type { Ctor, Provider, Token } from "../provider/types";
import type { iInjector } from "./injector";
import { Injector } from "./injector";

type MaybeAsyncFactory<T> = () => T | Promise<T>;
interface iInjectionOptions {
  /**
   * Whether to cache the result of the injection function
   * Prevents multiple invocations from creating multiple sub-containers or injections.
   *
   * When `false`, every call creates a fresh sub-container bound to the parent's
   * lifecycle (destroyed when the parent is destroyed). On a long-lived parent
   * these accumulate one per call until the parent is destroyed — by design,
   * since caching is opted out. To release request-scoped work eagerly, prefer
   * {@link injectGroupAsync} (which returns the sub-container's `Injector`, so
   * you can call `injector.destroy()`) or manage a child container explicitly;
   * `injectAsync`/`injectEntryAsync` return only the produced instance and do
   * not expose a per-call disposal handle.
   * @default true
   */
  withCache?: boolean;

  /**
   * Overrides to provide to the sub-container
   * These will be provided in addition to the main injection
   * @default []
   */
  config?: Provider[];

  /**
   * Allows to use the function with specified injector outside of Injection Context.
   * By default, the injector is obtained from the current injection context.
   * @default undefined
   */
  injector?: iInjector;
}

/**
 * Creates an async function that injects a group of dependencies as a sub-container.
 * The returned function, when called, will create a new sub-container, provide the given dependencies,
 * bootstrap it, and return its injector.
 *
 * @note
 * `injectGroupAsync` should be called within an injection context where the parent container is accessible.
 *
 * @param fn - A function that returns an array of providers or a promise resolving to one
 * @returns A function that returns a promise resolving to the injector of the sub-container
 */
export function injectGroupAsync(
  fn: MaybeAsyncFactory<Provider[]>,
  opts?: iInjectionOptions,
): () => Promise<iInjector> {
  return createSubContainerCache(opts, async (subContainer, attempt) => {
    subContainer.provide(await fn());
    bootstrapChild(subContainer, attempt);
    return subContainer.get(Injector);
  });
}

/**
 * Creates an async function that injects a dependency for the given token or constructor.
 * The returned function, when called, will create a new sub-container,
 * provide the token or constructor, bootstrap it, and return the resolved instance(s).
 *
 * @note
 * `injectAsync` should be called within an injection context where the parent container is accessible.
 *
 * @template T - The type of value being injected
 * @param fn - A function that returns a token, constructor, or a promise resolving to one
 * @returns A function that returns a promise resolving to the injected instance(s)
 */
export function injectAsync<T>(
  fn: MaybeAsyncFactory<MultiNodeToken<T>>,
  opts?: iInjectionOptions,
): () => Promise<T[]>;
export function injectAsync<T>(
  fn: MaybeAsyncFactory<NodeToken<T>>,
  opts?: iInjectionOptions,
): () => Promise<T>;
export function injectAsync<T>(
  fn: MaybeAsyncFactory<Ctor<T>>,
  opts?: iInjectionOptions,
): () => Promise<T>;
export function injectAsync<T>(
  fn: MaybeAsyncFactory<Token<T>>,
  opts?: iInjectionOptions,
): () => Promise<T | T[]> {
  return createSubContainerCache(opts, async (subContainer, attempt) => {
    const token = await fn();
    subContainer.provide(token);
    bootstrapChild(subContainer, attempt);
    return subContainer.get(extractToken(token) as any);
  });
}

/**
 * Configuration options for injectEntryAsync.
 */
export interface iEntrypointConfig<T extends Token<any>> {
  readonly entrypoint: T;
  readonly providers: Provider[];
}

/**
 * Creates an async function that injects a sub-container with a specific entrypoint.
 * The returned function, when called, will create a new sub-container,
 * provide the given providers, bootstrap it, and return the resolved instance(s) of the entrypoint.
 *
 * @note
 * `injectEntryAsync` should be called within an injection context where the parent container is accessible.
 *
 * @template T - The type of the entrypoint token
 * @param fn - A function that returns an entrypoint configuration or a promise resolving to one
 * @returns A function that returns a promise resolving to the injected instance(s) of the entrypoint
 */
export function injectEntryAsync<T>(
  fn: MaybeAsyncFactory<iEntrypointConfig<NodeToken<T>>>,
  opts?: iInjectionOptions,
): () => Promise<T>;
export function injectEntryAsync<T>(
  fn: MaybeAsyncFactory<iEntrypointConfig<Ctor<T>>>,
  opts?: iInjectionOptions,
): () => Promise<T>;
export function injectEntryAsync<T>(
  fn: MaybeAsyncFactory<iEntrypointConfig<MultiNodeToken<T>>>,
  opts?: iInjectionOptions,
): () => Promise<T[]>;
export function injectEntryAsync<T>(
  fn: MaybeAsyncFactory<iEntrypointConfig<Token<T>>>,
  opts?: iInjectionOptions,
): () => Promise<T | T[]> {
  return createSubContainerCache(opts, async (subContainer, attempt) => {
    const { entrypoint, providers } = await fn();
    subContainer.provide(providers);
    bootstrapChild(subContainer, attempt);
    return subContainer.get(extractToken(entrypoint) as any);
  });
}

interface iCachedLoad<T> {
  child: NodeContainer | null;
  pending?: Promise<T>;
  resolve?: (result: Promise<T>) => void;
  reject?: (error: unknown) => void;
}

function bootstrapChild<T>(child: NodeContainer, attempt: iCachedLoad<T> | null): void {
  child.bootstrap();
  if (!attempt) return;
  // Capture only this attempt. The child can outlive the getter and its loader,
  // and a retry may already own a new cache entry when this callback runs.
  child.get(LifecycleRef).beforeDestroy(() => {
    attempt.child = null;
    attempt.pending = undefined;
  });
}

function createSubContainerCache<T>(
  opts: iInjectionOptions | undefined,
  factoryFn: (subContainer: NodeContainer, attempt: iCachedLoad<T> | null) => Promise<T>,
): () => Promise<T> {
  const injector = opts?.injector ?? nodeInject(Injector);
  const { container: parent } = injector;
  const lifecycle = opts?.injector
    ? opts.injector.get(LifecycleRef)
    : nodeInject(LifecycleRef);
  const withCache = opts?.withCache ?? true;

  let cache: iCachedLoad<T> | null = null;

  return () => {
    if (lifecycle.destroyed) throw InjectionError.destroyed();
    // A consumer can destroy the child through its injector while the parent lives.
    if (cache && (!cache.child || cache.child.destroyed)) cache = null;
    if (cache) {
      const active = cache;
      if (active.pending) return active.pending;
      // A synchronous subscriber can call back before the loader returns its
      // promise. Only that path needs a placeholder to share the same result.
      active.pending = new Promise<T>((resolve, reject) => {
        active.resolve = resolve;
        active.reject = reject;
      });
      // Match the cached rejection policy even if config fails synchronously.
      active.pending.catch(() => {});
      return active.pending;
    }

    const subContainer = new NodeContainer({ parent });
    const attempt: iCachedLoad<T> | null = withCache ? { child: subContainer } : null;
    cache = attempt;
    let pending: Promise<T>;
    try {
      const config = opts?.config;
      if (config) subContainer.provide(config);
      pending = factoryFn(subContainer, attempt);
    } catch (err) {
      if (cache === attempt) cache = null;
      attempt?.reject?.(err);
      // The parent already holds a destroy hook, even if config threw synchronously.
      disposeFailedChild(subContainer);
      throw err;
    }

    if (!attempt) {
      // The caller owns this rejection. A detached catch would mark an
      // ignored failure as handled and silence the host's rejection event.
      return pending.catch((error) => {
        disposeFailedChild(subContainer);
        throw error;
      });
    }

    // Clean up the original promise before even a reentrant subscriber can retry.
    pending.catch(() => {
      if (cache === attempt) cache = null;
      disposeFailedChild(subContainer);
    });
    if (attempt.resolve) {
      attempt.resolve(pending);
      attempt.resolve = undefined;
      attempt.reject = undefined;
    }
    attempt.pending ??= pending;
    return attempt.pending;
  };
}

function disposeFailedChild(child: NodeContainer): void {
  if (child.destroyed) return;
  try {
    child.destroy();
  } catch (error) {
    // Never replace the build error or reject the detached cleanup promise.
    try {
      Illuma.logger.error("[Illuma] Failed to clean up async child", error);
    } catch {
      // Custom loggers may throw.
    }
  }
}
