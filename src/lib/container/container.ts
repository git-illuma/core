import { getInjectableToken, isConstructor, isInjectable } from "../api/decorator";
import { nodeInject } from "../api/injection";
import type { NodeBase } from "../api/token";
import { MultiNodeToken, NodeToken } from "../api/token";
import { extractToken, isNodeBase } from "../api/token-utils";
import type { InjectorFn, iNodeInjectorOptions } from "../api/types";
import { InjectionContext, instantiateProvider } from "../context/context";
import { InjectionError } from "../errors";
import { Illuma } from "../global/global";
import type { iMiddleware } from "../plugins/middlewares";
import { runMiddlewares } from "../plugins/middlewares/runner";
import {
  extractProvider,
  ProtoNodeMulti,
  ProtoNodeSingle,
  readNodeInstance,
  resolveTreeNode,
  TreeRootNode,
} from "../provider";
import type { ProtoNode } from "../provider/proto";
import type { UpstreamGetter } from "../provider/resolver";
import type { TreeNode } from "../provider/tree-node";
import type { Ctor, iNodeProvider, Provider, Token } from "../provider/types";
import { now } from "../utils/clock";
import { Injector, InjectorImpl } from "../utils/injector";
import { LifecycleRef, LifecycleRefImpl } from "./lifecycle";
import type { iContainerOptions, iDIContainer } from "./types";

// ESM and CJS have distinct constructors. Only traverse parents that implement
// the same internal lifecycle and graph protocol.
const CONTAINER_BRAND = Symbol.for("@illuma/core/NodeContainer/v1");

function isNodeContainer(parent?: iDIContainer): parent is NodeContainer {
  return !!parent && CONTAINER_BRAND in parent;
}

/**
 * Prunes a weakly linked child's parent registrations once the child itself has
 * been collected, so a parent that outlives many discarded children does not
 * accumulate dead hook closures.
 *
 * The held value is the plain array of unsubscribers and the callback closes
 * over nothing: a held value that reaches the target, however indirectly, keeps
 * it alive forever and silently turns the weak link back into a strong one.
 */
const PARENT_LINK_REGISTRY: FinalizationRegistry<Array<() => void>> | null =
  typeof FinalizationRegistry === "undefined" || typeof WeakRef === "undefined"
    ? null
    : new FinalizationRegistry<Array<() => void>>((unsubscribers) => {
        for (const unsubscribe of unsubscribers) unsubscribe();
      });

/**
 * `WeakRef` and `FinalizationRegistry` are ES2021, one level above the library's
 * ES2020 floor, and the only thing in it that reaches past that floor. Both are
 * required: a `WeakRef` without the registry would stop retaining children but
 * would never prune their registrations, quietly trading one accumulation for
 * another. An engine missing either keeps the strong link rather than failing to
 * build a container at all — the option is an optimisation, not a correctness
 * requirement.
 */
const WEAK_PARENT_LINK_SUPPORTED = PARENT_LINK_REGISTRY !== null;

let weakLinkWarned = false;

function warnWeakLinkUnsupported(): void {
  if (weakLinkWarned) return;
  weakLinkWarned = true;

  Illuma.logger.warn(
    "[Illuma] `weakParentLink` needs WeakRef and FinalizationRegistry (ES2021), which this environment does not provide. Falling back to a strong parent link: a child dropped without destroy() will be retained by its parent.",
  );
}

/**
 * Every weak parent hook is built here, at module scope, and never inside the
 * constructor.
 *
 * A JS engine allocates one context per scope, shared by every closure created
 * in it. The constructor's other branch builds `() => this.destroy()`, so `this`
 * lives in the constructor's context — and any hook created alongside it would
 * reach the child through that shared context no matter how carefully it avoids
 * naming `this`. These factories capture nothing but the ref.
 */
function weakBootstrapHook(ref: WeakRef<NodeContainer>): () => void {
  return () => {
    ref.deref()?.bootstrap();
  };
}

function weakDestroyHook(ref: WeakRef<NodeContainer>): () => void {
  return () => {
    const target = ref.deref();
    if (target && !target.destroyed) target.destroy();
  };
}

function linkWeaklyToParent(
  child: NodeContainer,
  lifecycle: LifecycleRefImpl,
  cascadeBootstrap: boolean,
): { bootstrap?: () => void; destroy: () => void } {
  const ref = new WeakRef(child);
  const unsubscribers: Array<() => void> = [];

  let bootstrap: (() => void) | undefined;
  if (cascadeBootstrap) {
    bootstrap = lifecycle.onChildBootstrap(weakBootstrapHook(ref));
    unsubscribers.push(bootstrap);
  }

  const destroy = lifecycle.onChildDestroy(weakDestroyHook(ref));
  unsubscribers.push(destroy);

  PARENT_LINK_REGISTRY?.register(child, unsubscribers, child);

  return { bootstrap, destroy };
}

/**
 * The main Dependency Injection Container class that holds registered providers
 * and resolves instances of those dependencies.
 *
 * The container supports hierarchical scoping, allowing child containers to inherit
 * providers from parent containers while maintaining their own registrations. It also supports lifecycle management, ensuring proper cleanup of resources when containers are destroyed.
 *
 * @param options - Optional configuration for the container
 *
 * @example
 * ```typescript
 * const container = new NodeContainer();
 * container.provide({ provide: CONFIG_TOKEN, useValue: { apiKey: '123' } });
 * container.bootstrap();
 *
 * const config = container.get(CONFIG_TOKEN);
 * ```
 */
export class NodeContainer extends Illuma implements iDIContainer {
  protected get [CONTAINER_BRAND](): true {
    return true;
  }

  private _bootstrapped = false;
  private _rootNode?: TreeRootNode;

  private _unsubParentBootstrap?: () => void;
  private readonly _unsubParentDestroy?: () => void;

  private readonly _parent?: iDIContainer;
  private readonly _protoNodes = new Map<NodeToken<any>, ProtoNodeSingle<any>>();
  private readonly _multiProtoNodes = new Map<MultiNodeToken<any>, ProtoNodeMulti<any>>();
  protected readonly _lifecycle: LifecycleRefImpl = new LifecycleRefImpl();
  protected readonly _injector: InjectorImpl = new InjectorImpl(this);

  /**
   * Indicates whether the container has been destroyed.
   */
  public get destroyed(): boolean {
    return this._lifecycle.destroyed;
  }

  /**
   * Indicates whether the container has been bootstrapped.
   */
  public get bootstrapped(): boolean {
    return this._bootstrapped;
  }

  constructor(protected readonly _opts?: iContainerOptions) {
    super();
    this._parent = _opts?.parent;

    if (this._parent) {
      if (this._parent.destroyed) {
        throw InjectionError.parentDestroyed();
      }

      if (isNodeContainer(this._parent)) {
        const lifecycle = this._parent._lifecycle;

        const wantsWeakLink = _opts?.weakParentLink === true;
        if (wantsWeakLink && !WEAK_PARENT_LINK_SUPPORTED) warnWeakLinkUnsupported();

        if (wantsWeakLink && WEAK_PARENT_LINK_SUPPORTED) {
          const link = linkWeaklyToParent(this, lifecycle, !this._parent.bootstrapped);
          this._unsubParentBootstrap = link.bootstrap;
          this._unsubParentDestroy = link.destroy;
        } else {
          if (!this._parent.bootstrapped) {
            this._unsubParentBootstrap = lifecycle.onChildBootstrap(() =>
              this.bootstrap(),
            );
          }

          this._unsubParentDestroy = lifecycle.onChildDestroy(() => this.destroy());
        }
      }
    }
  }

  /**
   * Registers a provider in the container.
   * Must be called before {@link bootstrap}.
   *
   * @template T - The type of value being provided
   * @param provider - The provider configuration (token, class, or provider object)
   * @throws {InjectionError} If called after bootstrap or if a duplicate provider is detected
   *
   * @example
   * ```typescript
   * // Provide a value
   * container.provide({ provide: CONFIG_TOKEN, value: { apiKey: '123' } });
   *
   * // Provide a factory
   * container.provide({ provide: LOGGER_TOKEN, factory: () => new ConsoleLogger() });
   *
   * // Provide an injectable class directly
   * container.provide(UserService);
   *
   * // Provide a class override
   * container.provide({ provide: ServiceClass, useClass: ServiceOverride });
   * ```
   */
  public provide<T>(provider: Provider<T>): void {
    if (this.destroyed) throw InjectionError.destroyed();
    if (this._bootstrapped) {
      throw InjectionError.bootstrapped();
    }

    if (Array.isArray(provider)) {
      for (const item of provider) this.provide(item);
      return;
    }

    // Handle node token declarations
    if (provider instanceof MultiNodeToken) {
      this._registerMultiDeclaration(provider);
      return;
    }

    // Handle multi node token declarations
    if (provider instanceof NodeToken) {
      this._registerSingleDeclaration(provider);
      return;
    }

    // Handle constructors
    if (typeof provider === "function") {
      if (!isInjectable<T>(provider)) throw InjectionError.invalidCtor(provider);

      const token = getInjectableToken<T>(provider);
      if (!(token instanceof NodeToken)) throw InjectionError.invalidCtor(provider);

      const existing = this._assertSingleFactoryAssignable(token);

      const factory = token.opts?.factory ?? (() => new provider());
      if (existing) {
        existing.setFactory(factory);
        return;
      }

      const proto = new ProtoNodeSingle<T>(token, factory);
      this._protoNodes.set(token, proto);
      return;
    }

    // Extract token and retriever from provider object or constructor
    const obj = provider as iNodeProvider<T>;
    const token = extractToken(obj.provide);
    const retriever = extractProvider<T>(obj);

    if (token instanceof MultiNodeToken) {
      const multiProto = this._multiProtoNodes.get(token);
      if (multiProto) {
        multiProto.addProvider(retriever);
        return;
      }

      const newProto = new ProtoNodeMulti<T>(token);
      this._multiProtoNodes.set(token, newProto);
      newProto.addProvider(retriever);
      return;
    }

    if (token instanceof NodeToken) {
      const existing = this._assertSingleFactoryAssignable(token);

      let factory: (() => T) | undefined;
      if (typeof retriever === "function") factory = retriever;
      if (isNodeBase<T>(retriever)) {
        if (retriever === token) throw InjectionError.loopAlias(token);
        factory = () => nodeInject<NodeBase<T>>(retriever);
      }

      if (existing && factory) {
        existing.setFactory(factory);
        return;
      }

      const proto = new ProtoNodeSingle<T>(token, factory);
      this._protoNodes.set(token, proto);
      return;
    }

    throw InjectionError.invalidProvider(JSON.stringify(provider));
  }

  /**
   * Finds a resolved dependency node in the container's injection tree.
   * Internal representation of a node is returned, which contains the instance and other metadata.
   *
   * @template T - The type of value the node provides.
   * @param token - The token or class to look up in the container.
   * @returns The corresponding tree node, or null if the container is not bootstrapped or the token is not found.
   */
  public findNode<T>(token: Token<T>): TreeNode<T> | null {
    if (!this._rootNode) return null;
    if (!this._bootstrapped) return null;

    if (isInjectable<T>(token)) {
      const node = getInjectableToken<T>(token);
      return this._rootNode.obtain(node);
    }

    const treeNode = this._rootNode.obtain(token as NodeBase<T>);
    return treeNode;
  }

  public bootstrap(): void {
    if (this.destroyed) throw InjectionError.destroyed();
    if (this._bootstrapped) throw InjectionError.doubleBootstrap();
    if (this._parent) {
      if (this._parent.destroyed) throw InjectionError.parentDestroyed();
      if (!this._parent.bootstrapped) throw InjectionError.parentNotBootstrapped();
    }

    const start = now();

    // Snapshot providers and lifecycle hooks so a build that throws rolls back
    // to the pre-bootstrap state instead of leaving cleared maps and stray
    // hooks (which would fire on retry or on a teardown that never bootstrapped).
    const protoSnapshot = new Map(this._protoNodes);
    const multiSnapshot = new Map(this._multiProtoNodes);
    const hookSnapshot = this._lifecycle.snapshotHooks();

    try {
      this.provide(Injector.withValue(this._injector));
      this.provide(LifecycleRef.withValue(this._lifecycle));
      this._rootNode = this._buildInjectionTree();
      this._rootNode.build(this._lifecycle);
    } catch (error) {
      this._rootNode = undefined;
      this._protoNodes.clear();
      this._multiProtoNodes.clear();
      for (const [token, proto] of protoSnapshot) this._protoNodes.set(token, proto);
      for (const [token, proto] of multiSnapshot) this._multiProtoNodes.set(token, proto);
      this._lifecycle.rollbackHooks(hookSnapshot);
      throw error;
    }

    this._bootstrapped = true;

    // Drop the parent's bootstrap-cascade hook: it has fired, and keeping it
    // retains this child for the parent's lifetime and risks a re-bootstrap.
    this._unsubParentBootstrap?.();
    this._unsubParentBootstrap = undefined;

    const end = now();
    const duration = end - start;
    if (this._opts?.measurePerformance) {
      Illuma.logger.log(`[Illuma] 🚀 Bootstrapped in ${duration.toFixed(2)} ms`);
    }

    this._lifecycle.runBootstrapHooks();

    // A bootstrap hook may have destroyed the container; skip diagnostics
    // rather than dereference the cleared _rootNode.
    if (!this._rootNode) return;

    // Run diagnostics if enabled or diagnostics modules are registered
    if (Illuma.hasDiagnostics()) {
      // Count totals and unused over the same population: user nodes, excluding
      // the built-in Injector / LifecycleRef, so the ratio compares like sets.
      const userNodes = Array.from(this._rootNode.dependencies).filter((node) => {
        if (!(node.proto instanceof ProtoNodeSingle)) return true;
        return node.proto.token !== Injector && node.proto.token !== LifecycleRef;
      });
      const unusedNodes = userNodes.filter((node) => node.allocations === 0);

      Illuma.onReport({
        totalNodes: userNodes.length,
        unusedNodes: unusedNodes,
        bootstrapDuration: duration,
      });
    }
  }

  /**
   * Retrieves an instance from the container.
   * Must be called after {@link bootstrap}.
   *
   * @template T - The type of value being retrieved (typically inferred)
   * @param token - The token or class to retrieve
   * @returns For NodeToken: a single instance. For MultiNodeToken: an array of instances.
   * @throws {InjectionError} If called before bootstrap or if the token is not found
   *
   * @example
   * ```typescript
   * // Get a single provider
   * const logger = container.get(LoggerToken);
   *
   * // Get a decorated class
   * const service = container.get(UserService);
   *
   * // Get multiple providers
   * const plugins = container.get(PluginToken); // Returns array
   * ```
   */
  public get<T>(token: MultiNodeToken<T>, options?: iNodeInjectorOptions): T[];
  public get<T>(
    token: NodeToken<T>,
    options: iNodeInjectorOptions & { optional: true },
  ): T | null;
  public get<T>(token: NodeToken<T>, options?: iNodeInjectorOptions): T;
  public get<T>(
    token: Ctor<T>,
    options: iNodeInjectorOptions & { optional: true },
  ): T | null;
  public get<T>(token: Ctor<T>, options?: iNodeInjectorOptions): T;
  public get<T>(provider: Token<T>, options?: iNodeInjectorOptions): T | T[] | null {
    if (!this._bootstrapped || !this._rootNode) {
      throw InjectionError.notBootstrapped();
    }

    const token = extractToken(provider);
    return this._resolve(token, options);
  }

  /**
   * @internal
   * Shared resolution algorithm for {@link get} and {@link produce}'s injector
   * retriever, so the two cannot drift on modifiers, hierarchy walking, or
   * root-singleton scoping.
   */
  private _resolve<T>(
    token: NodeBase<T>,
    options?: iNodeInjectorOptions,
  ): T | T[] | null {
    if (!this._rootNode) throw InjectionError.notBootstrapped();
    const { optional, self, skipSelf } = options ?? {};

    if (self && skipSelf) {
      throw InjectionError.conflictingStrategies(token);
    }

    if (!skipSelf) {
      const treeNode = this._rootNode.obtain(token);
      // self:true on a multi token yields only this container's own members.
      if (treeNode) return readNodeInstance(treeNode, self ?? false);
    }

    if (!self) {
      const upstream = this._getFromParent(token);
      if (upstream) return upstream.instance;
    }

    if (!isNodeContainer(this._parent)) {
      const rootSingleton = this._resolveSingletonFrom(this, token, true);
      if (rootSingleton) return rootSingleton.instance;
    }

    if (token instanceof MultiNodeToken) return [];
    if (optional) return null;

    throw InjectionError.notFound(token);
  }

  public produce<T>(fn: Ctor<T> | (() => T)): T {
    if (typeof fn !== "function") throw InjectionError.invalidProvider(fn);

    if (!this._bootstrapped || !this._rootNode) {
      throw InjectionError.notBootstrapped();
    }

    let factory: () => T;
    if (isInjectable<T>(fn)) {
      const f = getInjectableToken<T>(fn).opts?.factory;
      if (!f) factory = () => new fn();
      else factory = () => getInjectableToken<T>(fn).opts?.factory?.() as T;
    } else {
      factory = isConstructor(fn) ? () => new fn() : (fn as () => T);
    }

    if (!this._rootNode) throw InjectionError.notBootstrapped();

    // Same algorithm as get(), so produce()'s injections honor scoping identically.
    const retriever: InjectorFn = (token, options) => this._resolve(token, options);

    const middlewares = [...Illuma._middlewares, ...this.collectMiddlewares()];
    const contextFactory = () => instantiateProvider(factory, retriever);

    if (!middlewares.length) return this._lifecycle.runFactory(contextFactory);

    const deps = InjectionContext.scan(factory);
    return this._lifecycle.runFactory(() =>
      runMiddlewares(middlewares, {
        token: new NodeToken<T>("ProducedNode"),
        deps: new Set([...deps.values()].map((d) => d.token)),
        factory: contextFactory,
      }),
    );
  }

  public destroy(): void {
    if (this._lifecycle.destroyed) throw InjectionError.destroyed();

    // Tear the container down even if a destroy hook throws, so a misbehaving
    // hook cannot leave the container half-destroyed with no recovery path.
    try {
      this._lifecycle.destroy();
    } finally {
      if (this._rootNode) {
        this._rootNode.destroy();
        this._rootNode = undefined;
      }

      this._unsubParentBootstrap?.();
      this._unsubParentDestroy?.();
      PARENT_LINK_REGISTRY?.unregister(this);
      this._bootstrapped = false;
      this._protoNodes.clear();
      this._multiProtoNodes.clear();
    }
  }

  public child(options?: Omit<iContainerOptions, "parent">): iDIContainer {
    if (this.destroyed) throw InjectionError.destroyed();
    return new NodeContainer({ ...options, parent: this });
  }

  /** @internal */
  private _findNode<T>(token: Token<T>): TreeNode<T> | null {
    if (!this._rootNode) return null;
    if (!this._bootstrapped) return null;

    if (isInjectable<T>(token)) {
      const node = getInjectableToken<T>(token);
      return this._rootNode.find(node);
    }

    if (!isNodeBase<T>(token)) return null;
    return this._rootNode.find(token as NodeBase<T>);
  }

  /** @internal */
  private _getRootSingleton<T>(
    token: NodeToken<T>,
    instantiate = false,
  ): TreeNode<T> | null {
    if (!token.opts?.singleton) return null;
    let root: NodeContainer = this;

    while (isNodeContainer(root._parent)) root = root._parent;
    // Create protos and build the singleton with the owning bundle's resolver.
    if (root !== this) return root._getRootSingleton(token, instantiate);

    const existing = root._findNode(token);
    if (existing) {
      if (!root._rootNode) return existing;
      return instantiate ? root._rootNode.obtain(token) : existing;
    }

    // A failed late build may already have pooled some dependencies. Never let
    // its temporary protos shadow those instances on a retry or nested get().
    const singleNodes = root._bootstrapped
      ? new Map<NodeToken<any>, ProtoNodeSingle>()
      : root._protoNodes;
    let proto = singleNodes.get(token) as ProtoNodeSingle<T> | undefined;
    if (!proto) {
      proto = new ProtoNodeSingle(token, token.opts.factory);
      singleNodes.set(token, proto);
    } else if (!proto.hasFactory() && token.opts.factory) {
      proto.setFactory(token.opts.factory);
    }

    if (!root._bootstrapped || !root._rootNode) {
      return null;
    }

    const cache = new Map<ProtoNode, TreeNode>();
    const treeNode = resolveTreeNode(
      proto,
      cache,
      singleNodes,
      new Map(),
      undefined,
      root._findNode.bind(root),
    );

    root._rootNode.registerDependency(treeNode);

    return instantiate ? root._rootNode.obtain(token) : root._rootNode.find(token);
  }

  /** @internal */
  private _getFromParent<T>(token: Token<T>): TreeNode<T> | null {
    if (!isNodeContainer(this._parent)) return null;
    const parentNode = this._parent;

    // Walk the whole ancestor chain, not just the immediate parent: a plain
    // token on a grandparent must still resolve from a grandchild.
    for (
      let ancestor: NodeContainer | undefined = parentNode;
      ancestor;
      ancestor = isNodeContainer(ancestor._parent) ? ancestor._parent : undefined
    ) {
      const upstream = ancestor.findNode(token);
      if (upstream) return upstream;
    }

    return this._resolveSingletonFrom(parentNode, token, true);
  }

  /** @internal */
  private _resolverFromParent<T>(token: Token<T>): TreeNode<T> | null {
    if (!isNodeContainer(this._parent)) return null;

    // Build-time wiring mirrors runtime resolution: search every ancestor's
    // pool up to the root, regardless of how many levels separate them.
    for (
      let ancestor: NodeContainer | undefined = this._parent;
      ancestor;
      ancestor = isNodeContainer(ancestor._parent) ? ancestor._parent : undefined
    ) {
      const upstream = ancestor._findNode(token);
      if (upstream) return upstream;
    }

    return this._resolveSingletonFrom(this._parent, token, false);
  }

  /** @internal */
  private _buildInjectionTree(): TreeRootNode {
    // A thunk, not a frozen array: a node materialized lazily after bootstrap
    // reads the CURRENT middleware chain, so lazy get() matches produce() even
    // for a global middleware registered post-bootstrap.
    const root = new TreeRootNode(this._opts?.instant, () => [
      ...Illuma._middlewares,
      ...this.collectMiddlewares(),
    ]);
    const cache = new Map<ProtoNode, TreeNode>();

    const nodes: ProtoNode[] = [
      ...this._protoNodes.values(),
      ...this._multiProtoNodes.values(),
    ];

    const upstreamGetter: UpstreamGetter | undefined = isNodeContainer(this._parent)
      ? this._resolverFromParent.bind(this)
      : undefined;

    for (const node of nodes) {
      if (cache.has(node)) continue;

      const treeNode = resolveTreeNode(
        node,
        cache,
        this._protoNodes,
        this._multiProtoNodes,
        upstreamGetter,
      );

      root.addDependency(treeNode);
    }

    cache.clear();
    this._protoNodes.clear();
    this._multiProtoNodes.clear();

    return root;
  }

  /** @internal */
  private _registerMultiDeclaration<T>(token: MultiNodeToken<T>): void {
    const existing = this._multiProtoNodes.get(token);
    if (existing) {
      // Declaring a token that already has providers is a no-op,
      // mirroring declaration-then-implementation order
      if (existing.hasProviders()) return;
      throw InjectionError.duplicate(token);
    }

    this._multiProtoNodes.set(token, new ProtoNodeMulti<T>(token));
  }

  /** @internal */
  private _registerSingleDeclaration<T>(token: NodeToken<T>): void {
    const existing = this._protoNodes.get(token);
    if (existing) {
      // Declaring a token that already has a factory is a no-op,
      // mirroring declaration-then-implementation order
      if (existing.hasFactory()) return;
      throw InjectionError.duplicate(token);
    }

    this._protoNodes.set(token, new ProtoNodeSingle<T>(token));
  }

  /** @internal */
  private _assertSingleFactoryAssignable<T>(
    token: NodeToken<T>,
  ): ProtoNodeSingle<T> | undefined {
    const existing = this._protoNodes.get(token) as ProtoNodeSingle<T> | undefined;
    if (existing?.hasFactory()) throw InjectionError.duplicate(token);
    return existing;
  }

  /** @internal */
  private _resolveSingletonFrom<T>(
    container: NodeContainer,
    token: Token<T>,
    instantiate: boolean,
  ): TreeNode<T> | null {
    if (!(token instanceof NodeToken) || !token.opts?.singleton) return null;
    return container._getRootSingleton(token, instantiate);
  }

  /** @internal */
  protected collectMiddlewares(): iMiddleware[] {
    return [
      ...(this._parent &&
      "collectMiddlewares" in this._parent &&
      typeof this._parent.collectMiddlewares === "function"
        ? this._parent.collectMiddlewares()
        : []),
      ...this.middlewares,
    ];
  }
}
