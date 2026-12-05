import type { Cache } from '../types'
import { createCacheHelper } from './helper'
import { UNDEFINED } from './shared'

/**
 * A reversible snapshot of one cache entry, captured immediately before a
 * mutation touches the key. It is a shallow clone of the stored state object:
 * the state container can be restored wholesale while nested data references
 * (which SWR treats as immutable) are shared.
 */
export type MutationSnapshot = Record<string, any> | undefined

/**
 * A generation lease handed to a single mutation attempt for one serialized
 * key. The lease carries both the key's monotonic generation at acquisition
 * and the reversible snapshot. Only writes performed while
 * {@link MutationLease.isCurrent} returns `true` are accepted, so a stale
 * mutation — one superseded by a newer mutation/transaction, an unload, or a
 * cancellation — can neither commit nor roll back over newer data.
 */
export interface MutationLease {
  /** Monotonic id of the lease within its cache provider. */
  readonly id: number
  /** Serialized cache key this lease guards. */
  readonly key: string
  /** Generation of the key when the lease was acquired. */
  readonly generation: number
  /** Snapshot of the cache entry before the lease's first write. */
  readonly snapshot: MutationSnapshot
  /**
   * Whether this lease still owns the key's current generation. A lease stops
   * being current as soon as another lease is acquired for the same key or the
   * coordinator is invalidated (e.g. cache unload).
   */
  isCurrent: () => boolean
  /**
   * Fenced cache write through the canonical cache helper (merged state plus
   * subscriber notification). The write is skipped when the lease is no longer
   * current; returns whether it was applied.
   */
  write: (patch: Record<string, any>) => boolean
  /**
   * Fenced restore. With no argument the captured {@link MutationLease.snapshot}
   * is written back; otherwise `patch` is merged over the current entry. The
   * restore is skipped when the lease is no longer current; returns whether it
   * was applied.
   */
  restore: (patch?: Record<string, any>) => boolean
}

/**
 * Registration of an in-flight transaction run used for duplicate-submission
 * coalescing. The registry entry is written synchronously before the run's
 * first await, so two triggers dispatched in the same tick share one run.
 */
export interface MutationRunRegistration<T = unknown> {
  readonly id: string
  readonly dedupKey: string
  /** Settles with the canonical run's terminal outcome. */
  readonly promise: Promise<T>
  /** Cancels the canonical run (aborts its controller). */
  readonly abort: () => void
}

interface MutationCoordinator {
  /** Current generation per serialized key. */
  generations: Map<string, number>
  /** Monotonic lease/run id counter. */
  seq: number
  /** In-flight transaction runs keyed by their coalescing identity. */
  runs: Map<string, MutationRunRegistration>
}

// The coordinator is bound to the cache provider itself via a WeakMap, so it
// follows the provider's lifecycle and works with every custom `Cache`
// implementation (no extra Cache methods are required).
const coordinators = new WeakMap<Cache, MutationCoordinator>()

/**
 * Creates an `AbortController`, falling back to a minimal observable signal
 * in runtimes without the global. The fallback cannot interrupt an arbitrary
 * fetcher, but aborting still flips `signal.aborted` and notifies listeners,
 * and the generation fence guarantees the stale run never writes the cache.
 */
export const createMutationAbortController = (): AbortController => {
  if (typeof AbortController === 'function') {
    return new AbortController()
  }

  const listeners = new Set<() => void>()
  const signal = {
    aborted: false,
    reason: undefined,
    onabort: null,
    addEventListener(_type: string, listener: () => void) {
      listeners.add(listener)
    },
    removeEventListener(_type: string, listener: () => void) {
      listeners.delete(listener)
    },
    dispatchEvent() {
      return false
    }
  } as unknown as AbortSignal

  return {
    signal,
    abort(reason?: unknown) {
      if (signal.aborted) return
      ;(signal as { aborted: boolean; reason: unknown }).aborted = true
      ;(signal as { reason: unknown }).reason =
        reason ?? new Error('Mutation transaction was cancelled')
      listeners.forEach(listener => listener())
    }
  } as unknown as AbortController
}

const getCoordinator = (cache: Cache): MutationCoordinator => {
  let coordinator = coordinators.get(cache)
  if (!coordinator) {
    coordinator = {
      generations: new Map(),
      seq: 0,
      runs: new Map()
    }
    coordinators.set(cache, coordinator)
  }
  return coordinator
}

/**
 * Returns the current generation of a serialized key, or `0` if no
 * coordinator lease has ever been acquired for it.
 */
export const getMutationGeneration = (cache: Cache, key: string): number =>
  getCoordinator(cache).generations.get(key) ?? 0

/**
 * Acquires a generation lease for `key`: bumps the key's generation and
 * captures a reversible snapshot of the current cache entry.
 *
 * The returned lease is the only authority allowed to commit or roll back the
 * mutation that owns it.
 */
export const beginMutationLease = (
  cache: Cache,
  key: string
): MutationLease => {
  const coordinator = getCoordinator(cache)
  const generation = (coordinator.generations.get(key) ?? 0) + 1
  coordinator.generations.set(key, generation)
  const id = ++coordinator.seq

  // Snapshot the raw stored entry. `cache.get` returns the merged State object
  // written by the cache helper; a shallow clone is sufficient for restore.
  const rawEntry = cache.get(key)
  const snapshot: MutationSnapshot = rawEntry ? { ...rawEntry } : undefined

  // The canonical write path: merges the patch into the previous state and
  // notifies subscribed SWR hooks and custom cache subscribers.
  const [, set] = createCacheHelper<Record<string, any>, Record<string, any>>(
    cache,
    key
  )

  const lease: MutationLease = {
    id,
    key,
    generation,
    snapshot,
    isCurrent() {
      return coordinator.generations.get(key) === generation
    },
    write(patch) {
      if (coordinator.generations.get(key) !== generation) return false
      set(patch)
      return true
    },
    restore(patch) {
      if (coordinator.generations.get(key) !== generation) return false
      if (patch) {
        set(patch)
      } else if (snapshot) {
        set(snapshot)
      } else {
        // The key did not exist when the lease was acquired. Restore an empty
        // data/error state (using the internal UNDEFINED sentinel so SWR's
        // `isUndefined` checks treat the fields as cleared) instead of leaving
        // the optimistic entry behind.
        set({ data: undefined, error: UNDEFINED, _c: UNDEFINED })
      }
      return true
    }
  }

  return lease
}

/**
 * Registers an in-flight transaction run under `dedupKey`. If a run is already
 * active, the existing registration is returned and the new run must not
 * start (duplicate submission coalescing).
 */
export const registerMutationRun = <T>(
  cache: Cache,
  dedupKey: string,
  registration: MutationRunRegistration<T>
): {
  registration: MutationRunRegistration<T>
  existing?: MutationRunRegistration<T>
} => {
  const coordinator = getCoordinator(cache)
  const existing = coordinator.runs.get(dedupKey) as
    | MutationRunRegistration<T>
    | undefined
  if (existing) {
    return { registration: existing, existing }
  }
  coordinator.runs.set(dedupKey, registration as MutationRunRegistration)
  return { registration }
}

/**
 * Removes a run registration when it settles. The removal is identity-checked
 * so a superseded registration never evicts a newer run.
 */
export const unregisterMutationRun = (
  cache: Cache,
  dedupKey: string,
  registration: MutationRunRegistration
): void => {
  const coordinator = getCoordinator(cache)
  if (coordinator.runs.get(dedupKey) === registration) {
    coordinator.runs.delete(dedupKey)
  }
}

/**
 * Invalidates every generation and aborts every in-flight transaction for a
 * cache provider. Used by `unload` so writes from mutations/transactions that
 * resolve after the cache was cleared are fenced or cancelled.
 */
export const invalidateMutationCoordinator = (cache: Cache): void => {
  const coordinator = getCoordinator(cache)
  for (const key of coordinator.generations.keys()) {
    coordinator.generations.set(
      key,
      (coordinator.generations.get(key) ?? 0) + 1
    )
  }
  for (const run of coordinator.runs.values()) {
    try {
      run.abort()
    } catch {
      // An abort listener must never break cache unloading.
    }
  }
  coordinator.runs.clear()
}
