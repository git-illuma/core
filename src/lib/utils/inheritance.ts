import { nodeInject } from "../api/injection";
import type { MultiNodeToken, NodeBase, NodeToken } from "../api/token";
import { extractToken } from "../api/token-utils";
import { NodeContainer } from "../container";
import { LifecycleRef } from "../container/lifecycle";
import { InjectionError } from "../errors";
import type { Ctor, Provider, Token } from "../provider/types";
import type { iInjector } from "./injector";
import { Injector } from "./injector";

type MaybeAsyncFactory<T> = () => T | Promise<T>;

// Contextual typing uses the first overload even for .then()'s absent
// rejection handler. Its result must fit any provider without admitting
// an actual token (multi is always boolean). Keep T for inline construction.
type LoaderContext<T> = NodeBase<T> & Ctor<never> & { readonly multi: never };
type SingleProvider<T> = Ctor<T> | NodeToken<T>;
type InstanceOfProvider<P> =
  P extends Ctor<infer T> ? T : P extends NodeToken<infer T> ? T : never;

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
export function injectAsync<T>(
  fn: () => MultiNodeToken<T> | Promise<LoaderContext<T>>,
  opts?: iInjectionOptions,
): () => Promise<T[]>;
export function injectAsync<T>(
  fn: MaybeAsyncFactory<MultiNodeToken<T>>,
  opts?: iInjectionOptions,
): () => Promise<T[]>;
// Capture the whole return type before unwrapping separate promise branches.
export function injectAsync<T, R extends SingleProvider<T> | Promise<SingleProvider<T>>>(
  fn: () => R,
  opts?: iInjectionOptions,
): () => Promise<InstanceOfProvider<Awaited<R>>>;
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
  const injector = opts?.injector ?? nodeInject(Injector);
  const { container: parent } = injector;
  const lifecycle = opts?.injector
    ? opts.injector.get(LifecycleRef)
    : nodeInject(LifecycleRef);
  const withCache = opts?.withCache ?? true;

  const factory = (): Promise<T> => {
    const subContainer = new NodeContainer({ parent });
    if (opts?.config) subContainer.provide(opts.config);
    // Tear down the sub-container if the async build rejects, so repeated
    // attempts don't accumulate dead scopes on the parent's lifecycle.
    return factoryFn(subContainer).catch((err) => {
      if (!subContainer.destroyed) subContainer.destroy();
      throw err;
    });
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
    pending.catch(() => {
      if (cache === pending) cache = null;
    });
    return cache;
  };
}
