import type { Cache } from '../types'
import { isFunction } from './shared'

/**
 * Terminal lifecycle status of a hydration run.
 *
 * - `success`: the snapshot settled and the fenced commit ran (or the run
 *   completed its source successfully; whether the cache write was applied
 *   is tracked separately by `committed`).
 * - `failure`: the snapshot promise rejected or the commit writer threw.
 * - `cancelled`: the run was superseded, canceled explicitly, or the
 *   coordinator/cache provider was closed before it could commit.
 */
export type HydrationTerminalStatus = 'success' | 'failure' | 'cancelled'

/**
 * Why a settled hydration did not apply its snapshot to the cache. Every
 * discard is recorded on the terminal record so the outcome stays
 * verifiable after the run is gone.
 */
export type HydrationDiscardReason =
  | 'stale-snapshot-version'
  | 'stale-generation'
  | 'key-mismatch'
  | 'superseded-request'
  | 'mutation-overlap'
  | 'cache-data-changed'
  | 'commit-rejected'
  | 'cancelled'
  | 'disposed'

/**
 * A retained, inspectable terminal record for one hydration attempt.
 * Records are kept per key in a bounded ring, so repeated hydrations never
 * grow memory without bound while the last outcomes remain checkable.
 */
export interface HydrationTerminalRecord<T = unknown> {
  /** Monotonic id of the run within its coordinator. */
  readonly id: number
  /** Serialized cache key this run guarded. */
  readonly key: string
  /** Snapshot version validated together with `key` and `generation`. */
  readonly version: number
  /** Request generation captured when the run was submitted. */
  readonly generation: number
  /** Final lifecycle status. */
  readonly status: HydrationTerminalStatus
  /** Resolved snapshot value when the source settled successfully. */
  readonly data?: T
  /** Rejection reason (failure) or cancellation reason. */
  readonly error?: unknown
  /** Whether the fenced cache write was accepted. */
  readonly committed: boolean
  /** Reason the snapshot was discarded instead of committed. */
  readonly discardReason?: HydrationDiscardReason
  /** Coordinator clock at submission. */
  readonly startedAt: number
  /** Coordinator clock at settlement. */
  readonly settledAt: number
}

/**
 * Minimal abort signal surface. The global `AbortSignal` satisfies this
 * structurally; the coordinator also provides a fallback for runtimes that
 * do not expose `AbortController`.
 */
export interface HydrationSignalLike {
  readonly aborted: boolean
  readonly reason?: unknown
  addEventListener(type: 'abort', listener: () => void): void
  removeEventListener(type: 'abort', listener: () => void): void
}

/** Context handed to a fenced commit writer. */
export interface HydrationCommitContext {
  readonly key: string
  readonly version: number
  readonly generation: number
  /**
   * The triple fence: the snapshot version, serialized key and request
   * generation captured at submission must still be the current ones, and
   * the run must not have been canceled/disposed.
   */
  isCurrent: () => boolean
  readonly signal: HydrationSignalLike
}

/** A self-contained hydration submission. */
export interface HydrationRequest<T> {
  /** Serialized cache key. */
  key: string
  /** The snapshot payload: a plain value or a thenable (server snapshot / preload). */
  snapshot: T | PromiseLike<T>
  /**
   * Stable identity of this snapshot version. The coordinator maps equal
   * identities for the same key to the same monotonic version, which makes
   * repeated hydration of the same snapshot version idempotent. Defaults to
   * `snapshot` itself (object/promise references are identity-stable).
   */
  snapshotIdentity?: unknown
  /**
   * Fenced success writer. Called with the resolved value only when the
   * triple fence is current. Return `false` (or `void`) to reject the write
   * and record `commit-rejected`; return `true` when the cache was updated.
   */
  commit: (data: T, ctx: HydrationCommitContext) => boolean | void
  /** Optional fenced writer for a rejected snapshot. */
  commitError?: (error: unknown, ctx: HydrationCommitContext) => boolean | void
  /**
   * Optional caller liveness predicate (e.g. the owning hook is still
   * mounted and bound to the same key). Returning `false` discards the
   * commit without tearing down the shared cache-level run.
   */
  isActive?: () => boolean
  /** Optional external abort signal; aborting cancels this run. */
  signal?: HydrationSignalLike | AbortSignal
}

/** A lightweight triple-checked gate used by SWR's own request pipeline. */
export interface HydrationGate {
  readonly id: number
  readonly key: string
  readonly version: number
  readonly generation: number
  readonly signal: HydrationSignalLike
  /** Whether this gate still owns the current `(key, version, generation)`. */
  isCurrent: () => boolean
  /** Cancel the gate's run. */
  cancel: (reason?: unknown) => void
  readonly cancelled: boolean
  /** Reason the fence now fails, if any. */
  discardReason: () => HydrationDiscardReason | undefined
}

export interface HydrationSettlement<T = unknown> {
  status: HydrationTerminalStatus
  data?: T
  error?: unknown
  committed?: boolean
  discardReason?: HydrationDiscardReason
}

/**
 * Waits for the snapshot to settle, racing it against the run's abort
 * signal. When cancellation wins the run settles immediately (and releases
 * its permit) even if the underlying snapshot never resolves; the snapshot's
 * late settlement then has no committing continuation. The abort listener is
 * removed as soon as the snapshot settles first.
 */
const observeSnapshot = (
  run: HydrationRun
): Promise<
  | { kind: 'fulfilled'; value: any }
  | { kind: 'rejected'; reason: unknown }
  | { kind: 'cancelled'; reason: unknown }
> => {
  const settled = Promise.resolve(run.request.snapshot).then(
    value => ({ kind: 'fulfilled' as const, value }),
    reason => ({ kind: 'rejected' as const, reason })
  )

  if (run.controller.signal.aborted) {
    return Promise.resolve({
      kind: 'cancelled',
      reason: run.controller.signal.reason
    })
  }

  return new Promise(resolve => {
    const onAbort = () => {
      run.controller.signal.removeEventListener('abort', onAbort)
      resolve({
        kind: 'cancelled',
        reason: run.controller.signal.reason
      })
    }
    run.controller.signal.addEventListener('abort', onAbort)
    settled.then(outcome => {
      run.controller.signal.removeEventListener('abort', onAbort)
      resolve(outcome)
    })
  })
}

export interface HydrationCoordinatorOptions {
  /**
   * Maximum number of hydration runs (and `runLimited` tasks) that may hold
   * a concurrency permit at once. Queued runs wait FIFO. `Infinity`
   * disables the bound.
   * @defaultValue 8
   */
  maxConcurrency?: number
  /**
   * Maximum terminal records retained per key. Oldest records are evicted.
   * @defaultValue 32
   */
  historyLimitPerKey?: number
}

export interface HydrationCoordinator {
  readonly disposed: boolean
  /** Monotonic snapshot version for `(key, snapshotIdentity)`. Stable for the same identity. */
  versionOf: (key: string, snapshotIdentity: unknown) => number
  /** Latest snapshot version submitted for a key. */
  currentVersion: (key: string) => number
  /** Current request generation for a key. */
  generationOf: (key: string) => number
  /**
   * Submit a hydration. Repeated calls for the same `(key, version)` share
   * one run and one terminal record while active; after settlement the
   * retained terminal is returned, so re-hydrating the same version is
   * idempotent. A new snapshot version supersedes prior runs.
   */
  hydrate: <T>(req: HydrationRequest<T>) => Promise<HydrationTerminalRecord<T>>
  /**
   * Register a lightweight triple-fence gate for a request that owns its
   * own resolution/commit (used by the core revalidation pipeline).
   */
  beginGate: (key: string, version?: number) => HydrationGate
  /** Record the terminal outcome of a gate. */
  settleGate: <T>(
    gate: HydrationGate,
    settlement: HydrationSettlement<T>
  ) => HydrationTerminalRecord<T>
  /** Cancel the active run/gate for one key (or every key when omitted). */
  cancel: (key?: string, reason?: unknown) => number
  /** Cancel every active run/gate. */
  cancelAll: (reason?: unknown) => number
  /** Bump a key's request generation, fencing older runs. */
  invalidate: (key: string, reason?: unknown) => void
  /** Run `task` under the coordinator's concurrency limit. */
  runLimited: <T>(
    task: () => Promise<T> | T,
    signal?: HydrationSignalLike | AbortSignal
  ) => Promise<T>
  /** Close the coordinator: cancel all runs, release permits, mark disposed. */
  dispose: (reason?: unknown) => void
  /** Retained terminal records for a key (oldest first); omit for all keys. */
  terminals: (key?: string) => HydrationTerminalRecord[]
  /** Most recent terminal record for a key. */
  latestTerminal: (key: string) => HydrationTerminalRecord | undefined
  /** Runs currently holding a concurrency permit. */
  activeCount: () => number
  /** Runs/tasks waiting for a permit. */
  queuedCount: () => number
}

interface AbortControllerLike {
  signal: HydrationSignalLike
  abort: (reason?: unknown) => void
}

/**
 * Creates an `AbortController`, falling back to a minimal observable signal
 * in runtimes without the global. The fallback cannot interrupt an arbitrary
 * fetcher/snapshot promise, but aborting flips the signal and notifies
 * listeners; the generation/version fence guarantees the stale run never
 * writes the cache.
 */
const createAbortController = (): AbortControllerLike => {
  if (typeof AbortController === 'function') {
    return new AbortController() as unknown as AbortControllerLike
  }

  const listeners = new Set<() => void>()
  const signal: HydrationSignalLike = {
    aborted: false,
    reason: undefined,
    addEventListener(_type, listener) {
      listeners.add(listener)
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener)
    }
  }
  return {
    signal,
    abort(reason) {
      if (signal.aborted) return
      ;(signal as { aborted: boolean; reason?: unknown }).aborted = true
      ;(signal as { reason?: unknown }).reason =
        reason ?? new Error('Hydration was cancelled')
      listeners.forEach(listener => listener())
    }
  }
}

const isAbortSignalLike = (
  value: unknown
): value is HydrationSignalLike | AbortSignal =>
  !!value &&
  typeof value === 'object' &&
  'aborted' in value &&
  isFunction((value as { addEventListener?: unknown }).addEventListener)

/** Forwards an external abort signal to the run's own controller. */
const linkExternalSignal = (
  external: HydrationSignalLike | AbortSignal | undefined,
  controller: AbortControllerLike
): (() => void) | undefined => {
  if (!external || !isAbortSignalLike(external)) return undefined
  const reasonOf = () =>
    (external as { reason?: unknown }).reason ??
    new Error('Hydration was cancelled')
  if (external.aborted) {
    controller.abort(reasonOf())
    return undefined
  }
  const onAbort = () => controller.abort(reasonOf())
  external.addEventListener('abort', onAbort)
  return () => external.removeEventListener('abort', onAbort)
}

interface QueuedWaiter {
  resolve: (release: () => void) => void
  reject: (error: unknown) => void
  onAbort?: () => void
  signal?: HydrationSignalLike | AbortSignal
}

/** FIFO semaphore bounding concurrent permit holders. */
class Semaphore {
  private active = 0
  private readonly queue: QueuedWaiter[] = []

  constructor(private readonly max: number) {}

  get activeCount() {
    return this.active
  }

  get queuedCount() {
    return this.queue.length
  }

  private get unlimited() {
    return !Number.isFinite(this.max)
  }

  acquire(signal?: HydrationSignalLike | AbortSignal): Promise<() => void> {
    if (this.unlimited || this.active < this.max) {
      this.active++
      return Promise.resolve(this.createRelease())
    }
    if (signal && signal.aborted) {
      return Promise.reject(
        (signal as { reason?: unknown }).reason ??
          new Error('Hydration was cancelled while queued')
      )
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueuedWaiter = { resolve, reject, signal }
      if (signal && isAbortSignalLike(signal)) {
        waiter.onAbort = () => {
          const index = this.queue.indexOf(waiter)
          if (index >= 0) this.queue.splice(index, 1)
          signal.removeEventListener('abort', waiter.onAbort as () => void)
          reject(
            (signal as { reason?: unknown }).reason ??
              new Error('Hydration was cancelled while queued')
          )
        }
        signal.addEventListener('abort', waiter.onAbort)
      }
      this.queue.push(waiter)
    })
  }

  /** Cancels every queued waiter (used by dispose). */
  rejectQueued(reason: unknown) {
    while (this.queue.length) {
      const waiter = this.queue.shift()!
      if (waiter.onAbort && waiter.signal && isAbortSignalLike(waiter.signal)) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      waiter.reject(reason)
    }
  }

  private createRelease(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active--
      this.pump()
    }
  }

  private pump() {
    while (this.queue.length && (this.unlimited || this.active < this.max)) {
      const waiter = this.queue.shift()!
      if (waiter.onAbort && waiter.signal && isAbortSignalLike(waiter.signal)) {
        waiter.signal.removeEventListener('abort', waiter.onAbort)
      }
      this.active++
      waiter.resolve(this.createRelease())
    }
  }
}

interface HydrationRun {
  readonly id: number
  readonly key: string
  readonly version: number
  readonly generation: number
  readonly identity: unknown
  // Runs of different data types share the registry maps; the public
  // `hydrate<T>` boundary preserves the caller's type.
  readonly request: HydrationRequest<any>
  readonly controller: AbortControllerLike
  readonly coalesceKey: string
  readonly startedAt: number
  promise?: Promise<HydrationTerminalRecord>
  cancelled: boolean
  permitHeld: boolean
  settled: boolean
  unlinkExternal?: () => void
}

interface GateImpl extends HydrationGate {
  readonly run: HydrationRun
}

const CANCELLED_MESSAGE = 'Hydration was cancelled'
const DISPOSED_MESSAGE = 'Hydration coordinator was disposed'

export const createHydrationCoordinator = (
  options: HydrationCoordinatorOptions = {}
): HydrationCoordinator => {
  const maxConcurrency = options.maxConcurrency ?? 8
  const historyLimitPerKey = options.historyLimitPerKey ?? 32

  // Monotonic ids for runs/gates/records.
  let seq = 0
  let gateSeq = 0
  // Per-key snapshot payload identity -> version, and the latest version.
  const versionsByKey = new Map<string, Map<unknown, number>>()
  const latestVersionByKey = new Map<string, number>()
  // Per-key request generation.
  const generationByKey = new Map<string, number>()
  // Coalescing registry: `key + '\u0000' + version` -> canonical run.
  const runsByCoalesceKey = new Map<string, HydrationRun>()
  // Every live run/gate id set per key (for key-scoped cancellation).
  const runsByKey = new Map<string, Set<HydrationRun>>()
  // Bounded terminal history per key.
  const terminalsByKey = new Map<string, HydrationTerminalRecord[]>()

  const semaphore = new Semaphore(maxConcurrency)
  let disposed = false

  const now = () => Date.now()

  const bumpGeneration = (key: string): number => {
    const next = (generationByKey.get(key) ?? 0) + 1
    generationByKey.set(key, next)
    return next
  }

  const versionOf = (key: string, identity: unknown): number => {
    let byIdentity = versionsByKey.get(key)
    if (!byIdentity) {
      byIdentity = new Map()
      versionsByKey.set(key, byIdentity)
    }
    const existing = byIdentity.get(identity)
    if (existing !== undefined) return existing

    // New snapshot content for the key: versions are monotonic per key.
    const version = (latestVersionByKey.get(key) ?? 0) + 1
    latestVersionByKey.set(key, version)
    byIdentity.set(identity, version)

    // Bound the identity registry: drop the oldest identity once it grows
    // past the history cap. Run/terminal registries keep the outcomes.
    if (byIdentity.size > historyLimitPerKey) {
      const oldest = byIdentity.keys().next().value
      if (oldest !== undefined) byIdentity.delete(oldest)
    }
    return version
  }

  const appendTerminal = (
    run: HydrationRun,
    settlement: HydrationSettlement<any>
  ): HydrationTerminalRecord => {
    const record: HydrationTerminalRecord = {
      id: run.id,
      key: run.key,
      version: run.version,
      generation: run.generation,
      status: settlement.status,
      data: settlement.data,
      error: settlement.error,
      committed: settlement.committed ?? false,
      discardReason: settlement.discardReason,
      startedAt: run.startedAt,
      settledAt: now()
    }
    const history = terminalsByKey.get(run.key) || []
    history.push(record)
    if (history.length > historyLimitPerKey) {
      history.splice(0, history.length - historyLimitPerKey)
    }
    terminalsByKey.set(run.key, history)
    return record
  }

  const discardReasonFor = (run: HydrationRun): HydrationDiscardReason => {
    if (disposed) return 'disposed'
    if (run.cancelled || run.controller.signal.aborted) return 'cancelled'
    if (run.version !== latestVersionByKey.get(run.key))
      return 'stale-snapshot-version'
    return 'stale-generation'
  }

  const isRunCurrent = (
    run: HydrationRun,
    extraActive?: () => boolean
  ): boolean => {
    if (
      disposed ||
      run.settled ||
      run.cancelled ||
      run.controller.signal.aborted
    ) {
      return false
    }
    // Triple validation: snapshot version + key + request generation.
    if (run.version !== latestVersionByKey.get(run.key)) return false
    if (run.generation !== generationByKey.get(run.key)) return false
    if (extraActive && !extraActive()) return false
    return true
  }

  const registerRun = (run: HydrationRun) => {
    runsByCoalesceKey.set(run.coalesceKey, run)
    let keyRuns = runsByKey.get(run.key)
    if (!keyRuns) {
      keyRuns = new Set()
      runsByKey.set(run.key, keyRuns)
    }
    keyRuns.add(run)
  }

  const unregisterRun = (run: HydrationRun) => {
    run.settled = true
    run.unlinkExternal?.()
    const keyRuns = runsByKey.get(run.key)
    keyRuns?.delete(run)
    if (keyRuns && keyRuns.size === 0) runsByKey.delete(run.key)
  }

  /**
   * Prune settled coalescing runs for a key when a new version arrives, so
   * repeated snapshot bursts cannot accumulate run objects. Terminal
   * records remain in the bounded history.
   */
  const pruneSettledRuns = (key: string, keepCoalesceKey: string) => {
    for (const [coalesceKey, run] of runsByCoalesceKey) {
      if (run.key === key && coalesceKey !== keepCoalesceKey && run.settled) {
        runsByCoalesceKey.delete(coalesceKey)
      }
    }
  }

  const findTerminal = (
    key: string,
    id: number
  ): HydrationTerminalRecord | undefined =>
    terminalsByKey.get(key)?.find(record => record.id === id)

  const settleRun = async <T>(
    run: HydrationRun,
    settlement: HydrationSettlement<T>
  ): Promise<HydrationTerminalRecord<T>> => {
    if (run.settled)
      return findTerminal(run.key, run.id) as HydrationTerminalRecord<T>
    const record = appendTerminal(run, settlement)
    unregisterRun(run)
    return record as HydrationTerminalRecord<T>
  }

  const createContext = (run: HydrationRun): HydrationCommitContext => ({
    key: run.key,
    version: run.version,
    generation: run.generation,
    signal: run.controller.signal,
    isCurrent: () => isRunCurrent(run, run.request.isActive)
  })

  const executeRun = (run: HydrationRun): Promise<HydrationTerminalRecord> => {
    run.promise = (async () => {
      let release: (() => void) | undefined
      try {
        if (disposed) {
          return await settleRun(run, {
            status: 'cancelled',
            discardReason: 'disposed',
            error: new Error(DISPOSED_MESSAGE)
          })
        }

        try {
          release = await semaphore.acquire(run.controller.signal)
        } catch (error) {
          // Canceled while queued (or the coordinator was disposed).
          return await settleRun(run, {
            status: 'cancelled',
            error,
            discardReason: disposed ? 'disposed' : 'cancelled'
          })
        }
        run.permitHeld = true

        // Resolve the snapshot payload (racing cancellation). The thenable
        // is shared with the producer (server snapshot / preload), so
        // attaching a continuation never starts a second request.
        const outcome = await observeSnapshot(run)

        if (outcome.kind === 'cancelled') {
          return await settleRun(run, {
            status: 'cancelled',
            error: outcome.reason,
            discardReason: disposed ? 'disposed' : 'cancelled'
          })
        }

        if (outcome.kind === 'rejected') {
          const error = outcome.reason
          // A stale/superseded run must not surface its error either: only
          // the current `(version, key, generation)` may commit.
          if (!isRunCurrent(run, run.request.isActive)) {
            return await settleRun(run, {
              status: 'cancelled',
              error,
              committed: false,
              discardReason: discardReasonFor(run)
            })
          }
          // Source rejection: give the caller a fenced error writer a chance
          // to surface the external error in the cache/UI.
          const ctx = createContext(run)
          let committed = false
          if (run.request.commitError) {
            try {
              committed = run.request.commitError(error, ctx) !== false
            } catch {
              committed = false
            }
          }
          return await settleRun(run, {
            status: 'failure',
            error,
            committed
          })
        }

        const data = outcome.value

        if (run.cancelled || run.controller.signal.aborted) {
          return await settleRun(run, {
            status: 'cancelled',
            data,
            discardReason: disposed ? 'disposed' : 'cancelled'
          })
        }

        if (!isRunCurrent(run, run.request.isActive)) {
          return await settleRun(run, {
            status: 'cancelled',
            data,
            committed: false,
            discardReason: discardReasonFor(run)
          })
        }

        const ctx = createContext(run)
        let committed = false
        try {
          const result = run.request.commit(data, ctx)
          committed = result !== false
        } catch (error) {
          return await settleRun(run, {
            status: 'failure',
            data,
            error,
            committed: false,
            discardReason: 'commit-rejected'
          })
        }

        // The commit writer is synchronous; re-validate the fence in case a
        // cancellation landed during the write.
        if (!ctx.isCurrent()) {
          return await settleRun(run, {
            status: 'cancelled',
            data,
            committed: false,
            discardReason: discardReasonFor(run)
          })
        }

        return await settleRun(run, {
          status: 'success',
          data,
          committed
        })
      } finally {
        if (run.permitHeld && release) release()
        run.permitHeld = false
      }
    })()
    return run.promise
  }

  const createRun = <T>(
    req: HydrationRequest<T>,
    version: number,
    generation: number,
    coalesceKey: string
  ): HydrationRun => {
    const controller = createAbortController()
    const run: HydrationRun = {
      id: ++seq,
      key: req.key,
      version,
      generation,
      identity: req.snapshotIdentity ?? req.snapshot,
      request: req as HydrationRequest<any>,
      controller,
      coalesceKey,
      startedAt: now(),
      cancelled: false,
      permitHeld: false,
      settled: false
    }
    run.unlinkExternal = linkExternalSignal(req.signal, controller)
    return run
  }

  const hydrate = <T>(
    req: HydrationRequest<T>
  ): Promise<HydrationTerminalRecord<T>> => {
    const identity = req.snapshotIdentity ?? req.snapshot
    const version = versionOf(req.key, identity)
    const coalesceKey = `${req.key}\u0000${version}`

    if (disposed) {
      const run = createRun(
        req,
        version,
        generationByKey.get(req.key) ?? 0,
        coalesceKey
      )
      return Promise.resolve(
        appendTerminal(run, {
          status: 'cancelled',
          discardReason: 'disposed',
          error: new Error(DISPOSED_MESSAGE)
        }) as HydrationTerminalRecord<T>
      )
    }

    // Idempotency: a repeated hydration of the same `(key, version)` joins the
    // canonical run instead of starting a second resolution/commit.
    const existing = runsByCoalesceKey.get(coalesceKey)
    if (existing && existing.promise) {
      return existing.promise as Promise<HydrationTerminalRecord<T>>
    }

    pruneSettledRuns(req.key, coalesceKey)

    const generation = bumpGeneration(req.key)
    latestVersionByKey.set(req.key, version)

    const run = createRun(req, version, generation, coalesceKey)
    registerRun(run)
    executeRun(run)
    return run.promise as Promise<HydrationTerminalRecord<T>>
  }

  const cancelRun = (run: HydrationRun, reason?: unknown): boolean => {
    if (run.settled) return false
    run.cancelled = true
    run.controller.abort(reason ?? new Error(CANCELLED_MESSAGE))
    // Bump the key generation so every older gate/run's triple fence fails.
    bumpGeneration(run.key)
    return true
  }

  const cancel = (key?: string, reason?: unknown): number => {
    if (disposed) return 0
    if (key === undefined) return cancelAll(reason)
    let count = 0
    const keyRuns = runsByKey.get(key)
    if (keyRuns) {
      for (const run of [...keyRuns]) {
        if (cancelRun(run, reason)) count++
      }
    }
    // Ensure the generation fence moves even if only gates were registered.
    bumpGeneration(key)
    return count
  }

  const cancelAll = (reason?: unknown): number => {
    if (disposed) return 0
    let count = 0
    for (const keyRuns of [...runsByKey.values()]) {
      for (const run of [...keyRuns]) {
        if (cancelRun(run, reason)) count++
      }
    }
    // Fail anything still waiting for a permit so no queued task survives.
    semaphore.rejectQueued(new Error(CANCELLED_MESSAGE))
    return count
  }

  const invalidate = (key: string, _reason?: unknown) => {
    if (disposed) return
    // Bumping the generation makes every live run's triple fence fail; the
    // run settles as a discarded stale-generation outcome when its snapshot
    // settles. Unlike `cancel`, the source wait is not aborted.
    bumpGeneration(key)
  }

  const beginGate = (key: string, version?: number): HydrationGate => {
    if (disposed) {
      const controller = createAbortController()
      controller.abort(new Error(DISPOSED_MESSAGE))
      return {
        id: ++seq,
        key,
        version: version ?? 0,
        generation: 0,
        signal: controller.signal,
        cancelled: true,
        isCurrent: () => false,
        cancel: () => {},
        discardReason: () => 'disposed'
      }
    }

    const resolvedVersion =
      version ?? versionOf(key, Symbol(`gate:${++gateSeq}`))
    const generation = bumpGeneration(key)
    latestVersionByKey.set(key, resolvedVersion)

    const controller = createAbortController()
    const run: HydrationRun = {
      id: ++seq,
      key,
      version: resolvedVersion,
      generation,
      identity: Symbol('gate'),
      request: { key, snapshot: undefined, commit: () => true },
      controller,
      coalesceKey: `${key}\u0000gate\u0000${gateSeq}`,
      startedAt: now(),
      cancelled: false,
      permitHeld: false,
      settled: false
    }
    registerRun(run)

    const gate: GateImpl = {
      id: run.id,
      key,
      version: run.version,
      generation: run.generation,
      signal: controller.signal,
      get cancelled() {
        return run.cancelled
      },
      run,
      isCurrent: () => isRunCurrent(run),
      cancel: (reason?: unknown) => {
        cancelRun(run, reason)
      },
      discardReason: () =>
        isRunCurrent(run) ? undefined : discardReasonFor(run)
    }
    return gate
  }

  const settleGate = <T>(
    gate: HydrationGate,
    settlement: HydrationSettlement<T>
  ): HydrationTerminalRecord<T> => {
    const impl = gate as GateImpl
    const run = impl.run
    if (run.settled)
      return findTerminal(gate.key, gate.id) as HydrationTerminalRecord<T>
    const record = appendTerminal(run, settlement)
    unregisterRun(run)
    return record as HydrationTerminalRecord<T>
  }

  const runLimited = <T>(
    task: () => Promise<T> | T,
    signal?: HydrationSignalLike | AbortSignal
  ): Promise<T> => {
    if (disposed) return Promise.reject(new Error(DISPOSED_MESSAGE))
    return (async () => {
      const release = await semaphore.acquire(signal)
      try {
        return await task()
      } finally {
        release()
      }
    })()
  }

  const dispose = (reason?: unknown) => {
    if (disposed) return
    disposed = true
    cancelAll(reason ?? new Error(DISPOSED_MESSAGE))
    semaphore.rejectQueued(new Error(DISPOSED_MESSAGE))
    // Drop coalescing/identity references; terminal history stays readable.
    runsByCoalesceKey.clear()
    runsByKey.clear()
    versionsByKey.clear()
    latestVersionByKey.clear()
    generationByKey.clear()
  }

  const terminals = (key?: string): HydrationTerminalRecord[] => {
    if (key !== undefined) return [...(terminalsByKey.get(key) || [])]
    return [...terminalsByKey.values()].reduce<HydrationTerminalRecord[]>(
      (all, history) => all.concat(history),
      []
    )
  }

  const latestTerminal = (key: string) => {
    const history = terminalsByKey.get(key)
    return history && history.length ? history[history.length - 1] : undefined
  }

  return {
    get disposed() {
      return disposed
    },
    versionOf,
    currentVersion: key => latestVersionByKey.get(key) ?? 0,
    generationOf: key => generationByKey.get(key) ?? 0,
    hydrate,
    beginGate,
    settleGate,
    cancel,
    cancelAll,
    invalidate,
    runLimited,
    dispose,
    terminals,
    latestTerminal,
    activeCount: () => semaphore.activeCount,
    queuedCount: () => semaphore.queuedCount
  }
}

// The coordinator is bound to the cache provider itself via a WeakMap, so it
// follows the provider's lifecycle and works with every custom `Cache`
// implementation (no extra Cache methods are required).
const coordinators = new WeakMap<Cache, HydrationCoordinator>()

export const getHydrationCoordinator = (cache: Cache): HydrationCoordinator => {
  let coordinator = coordinators.get(cache)
  if (!coordinator) {
    coordinator = createHydrationCoordinator()
    coordinators.set(cache, coordinator)
  }
  return coordinator
}

/** Returns the coordinator bound to a cache without creating one. */
export const peekHydrationCoordinator = (
  cache: Cache
): HydrationCoordinator | undefined => coordinators.get(cache)

/** Disposes and detaches the coordinator bound to a cache provider. */
export const disposeHydrationCoordinator = (
  cache: Cache,
  reason?: unknown
): void => {
  const coordinator = coordinators.get(cache)
  if (coordinator) {
    coordinator.dispose(reason)
    coordinators.delete(cache)
  }
}
