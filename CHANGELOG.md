# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Fixed
- `injectAsync` now infers the union of instances when a lazy loader chooses
  between classes. It also preserves array-valued single tokens selected with
  `import(...).then(...)` and accepts multi tokens resolved inside `new Promise`.
  These forms work with inferred types and explicit `injectAsync<T>`.
- An optional or multi injection skipped by the factory scan now raises `i500`
  when executed. A scanned dependency with no provider still returns `null`
  (optional) or `[]` (multi). Required dependencies still fail at bootstrap.
- A factory can read a token both normally and with `self: true` without
  leaking inherited values into the local result or creating a child singleton.
- Root singletons resolve consistently with `self` and `skipSelf`, regardless
  of provider order. Retrying a failed late singleton reuses any dependencies
  already created by the first attempt.
- A multi alias to a single token now honors ancestor bindings before the
  token's default factory. It no longer shadows the ancestor in the child.
- Lazy bootstrap reports `i400` for a single-token declaration with no
  implementation or default factory, without instantiating valid providers.
- Failed lazy factories, late singletons and `produce()` calls release their
  own resources and children while keeping successful nested lookups alive.
- A failed eager build runs cleanup for its own children and resources before
  retry, preserving the original error and pre-existing hooks.
- ESM and CommonJS containers from the same release can share a hierarchy.
  Loading an older bundle first no longer replaces the new scanner's teardown.

## 2.5.1 - 2026-08-16
### Fixed
- TypeScript consumers on `moduleResolution: node16` can compile against the
  package again. Every `exports` condition pointed `types` at the ESM `.d.ts`,
  so the `.d.cts` files the build emits and the tarball ships were unreachable
  and a CommonJS project got `TS1479` on every import. Each subpath now carries
  its own types under `import` and `require`.
- `@illuma/core/testkit` and `@illuma/core/plugins` resolve under the legacy
  `moduleResolution: node` as well, via `typesVersions`. Only the root entry had
  been reachable there, so a consumer on an older tsconfig could use the
  container but not the testkit or the plugin surface.

## 2.5.0 - 2026-08-16
### Added
- `iContainerOptions.weakParentLink` — opt-in weak parent-to-child link. The parent
  reaches such a child through a `WeakRef` and a `FinalizationRegistry` prunes the
  registration once the child is collected, so a container that is built and then
  abandoned without `destroy()` no longer pins itself to its parent for the parent's
  whole lifetime. Reachable children are still destroyed by the parent's cascade.
  Default (`false`) behaviour is unchanged. Needs both `WeakRef` and
  `FinalizationRegistry` (ES2021); where either is missing the option warns once and
  falls back to the strong link.
- `iDIContainer.child()` now accepts container options, so a child can be created with
  `instant` or `weakParentLink` without reaching for the `NodeContainer` constructor.

### Changed
- **The supported floor is now ES2020 / Node.js 14+, on every channel, and checked
  rather than claimed.** The build pins `target: 'es2020'`, the sources are written
  to the same level, and `README.md` lists what sets it. No engine loses support:
  with no explicit target esbuild had been emitting `esnext`, so every bundle
  released so far carried ES2022 class static blocks and this one is strictly more
  portable than any of them. The previous claim of ES2015 was never achievable,
  because `globalThis` is read at module scope and no build target can lower a
  runtime global.
- Two things that used to push the real floor above the documented one are gone.
  The last two `??=` operators (ES2021) are rewritten, so the JSR package — which
  publishes `src/`, not the bundle — is no longer a level stricter than npm. And
  bootstrap timing no longer reaches for `performance` unguarded: that global only
  arrived in Node.js 16, which had quietly made 16 the true floor for a diagnostic
  measurement. It now falls back to `Date.now()` where `performance` is absent.

### Fixed
- A teardown hook registered while a factory was being scanned is honoured
  rather than dropped, so a service that registers cleanup during the scan
  pass still has it run.

## 2.4.0 - 2026-06-30
### Added
- `iNodeTokenBaseOptions.global` — opt-in token-instance deduplication by name via
  a `globalThis` registry (mirrors the existing token-class dedup). Identically-named
  global tokens constructed in separately-bundled modules resolve to the same instance,
  so the container (which keys providers by reference) treats them as one. Enables a
  dynamically-imported plugin to bind a host's seam tokens without sharing a bundle.

### Changed
- The three remaining raw `throw new Error` sites now throw a typed `InjectionError`
  carrying a stable code, matching the rest of the library: a global-token kind conflict
  (`i600`), a middleware calling `next()` more than once (`i700`), and the internal
  unknown-`ProtoNode` invariant (`i800`). Messages are unchanged apart from the `[iNNN]`
  prefix, and callers can now branch on `error.code` for these cases.
- Completed the error reference (`TROUBLESHOOTING.md`): documented `i202`, `i304`, `i305`,
  and the new `i600`/`i700`/`i800` codes across the quick-reference table, table of contents,
  and detail sections; documented the `singleton` and `global` token options in `TOKENS.md`
  and `API.md`.
- Corrected stale examples: plugin imports now use the `@illuma/core/plugins` subpath
  (`Illuma`, `iMiddleware`, the diagnostics types, `iContextScanner`); fixed the `nodeInject`
  signature and `@NodeInjectable()` usage in `TECHNICAL_OVERVIEW.md`, the `iSpectator<T>`
  name and a malformed provider array in `TESTKIT.md`, and a request-scoped `injectGroupAsync`
  example in `ASYNC_INJECTION.md`.

### Fixed
- Tree-node resolution no longer leaves a node stranded as "in progress" when a factory
  or dependency throws. A failed resolution now resets its guard on every exit path, so a
  retried `get()` (lazy `instant: false` mode) or another consumer of a shared dependency
  re-runs the factory instead of reporting a bogus circular-dependency (`i401`) error.
  `MultiNodeToken` resolution also resets its members per attempt so a retry cannot
  accumulate duplicates.

## 2.3.0 - 2026-05-28

## 2.2.0 - 2026-05-10

## 2.1.3 - 2026-04-26

## 2.0.1 - 2026-03-29

## 2.0.0 - 2026-03-28

## 1.6.0 - 2026-02-01

## 1.5.2 - 2026-01-31

## 1.5.1 - 2026-01-11

## 1.5.0 - 2026-01-10

## 1.4.0 - 2026-01-10

## 1.3.1 - 2026-01-10

## 1.3.0 - 2026-01-10

## 1.2.1 - 2026-01-10

## 1.2.0 - 2026-01-10

## 1.1.0 - 2026-01-07
