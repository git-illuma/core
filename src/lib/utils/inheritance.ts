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

// TypeScript uses the first overload to type both new Promise(resolve => ...)
// and the absent rejection handler of .then(). Only supply a multi token
// when the expected result can be an array, or there is no expected type.
// Capture the whole getter so unions around or inside Promise stay intact.
// Extract<Expected, never> contributes no values to the return type.
type MultiLoaderToken<T, Expected> = [Expected] extends [never]
  ? MultiNodeToken<T>
  : (() => Promise<T[]>) extends Expected
    ? MultiNodeToken<T>
    : never;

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
  return createSubContainerCache(opts, async (subContainer) => {
    subContainer.provide(await fn());
    subContainer.bootstrap();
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
export function injectAsync<T, Expected = never>(
  fn: () => MultiNodeToken<T> | Promise<MultiLoaderToken<T, Expected>>,
  opts?: iInjectionOptions,
): (() => Promise<T[]>) | Extract<Expected, never>;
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
  return createSubContainerCache(opts, async (subContainer) => {
    const token = await fn();
    subContainer.provide(token);
    subContainer.bootstrap();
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
  return createSubContainerCache(opts, async (subContainer) => {
    const { entrypoint, providers } = await fn();
    subContainer.provide(providers);
    subContainer.bootstrap();
    return subContainer.get(extractToken(entrypoint) as any);
  });
}

function createSubContainerCache<T>(
  opts: iInjectionOptions | undefined,
  factoryFn: (subContainer: NodeContainer) => Promise<T>,
): () => Promise<T> {
  const explicit = opts?.injector;
  const injector = explicit ?? nodeInject(Injector);
  const { container: parent } = injector;
  const lifecycle = explicit ? explicit.get(LifecycleRef) : nodeInject(LifecycleRef);
  const withCache = opts?.withCache ?? true;

  const factory = (): Promise<T> => {
    const subContainer = new NodeContainer({ parent });
    try {
      const config = opts?.config;
      if (config) subContainer.provide(config);
      return factoryFn(subContainer).catch((err) => {
        disposeFailedChild(subContainer);
        throw err;
      });
    } catch (err) {
      // Construction already registered the child with its parent.
      disposeFailedChild(subContainer);
      throw err;
    }
  };

  if (!withCache) {
    return () => {
      if (lifecycle.destroyed) throw InjectionError.destroyed();
      return factory();
    };
  }

  // No beforeDestroy hook clears this cache: the getter already refuses to
  // resolve once the parent is destroyed, and a per-call hook on the shared
  // lifecycle would leak one callback per produce()d instance.
  let cache: Promise<T> | null = null;

  return () => {
    if (lifecycle.destroyed) throw InjectionError.destroyed();
    if (cache) return cache;

    const pending = factory();
    cache = pending;
    // Evict a rejected attempt so a later call retries with a fresh sub-container
    // instead of replaying the cached rejection. This also marks the promise as
    // handled, so a fire-and-forget rejection isn't reported as unhandled.
    // A detached observer must not adopt a successful result again.
    pending.then(
      () => {},
      () => {
        if (cache === pending) cache = null;
      },
    );
    return cache;
  };
}

function disposeFailedChild(child: NodeContainer): void {
  if (child.destroyed) return;
  try {
    child.destroy();
  } catch (error) {
    // Never replace the build error or reject the detached cleanup promise.
    try {
      const report = Illuma.logger.error(
        "[Illuma] Failed to clean up async child",
        error,
      );
      // A void logger may be implemented by an async function.
      void Promise.resolve(report).catch(() => {});
    } catch {
      // Custom loggers may throw.
    }
  }
}
