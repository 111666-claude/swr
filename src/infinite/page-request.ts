import type { Cache, Arguments } from '../_internal'
import type { InfinitePageRequest } from './types'

// Per-cache registry of *in-flight* page requests. It is keyed by the cache
// provider (a WeakMap entry disappears with the cache) and then by the
// serialized page key, so two concurrent `useSWRInfinite` runs that resolve to
// the same cursor share a single fetch instead of issuing duplicate requests.
// Entries are evicted as soon as the request settles: the registry only
// deduplicates overlapping requests, never completed ones, so a forced
// revalidation always starts a fresh fetch.
const infinitePageRequests = new WeakMap<
  Cache,
  Map<string, InfinitePageRequest<any>>
>()

const getRegistry = (cache: Cache) => {
  let registry = infinitePageRequests.get(cache)
  if (!registry) {
    registry = new Map()
    infinitePageRequests.set(cache, registry)
  }
  return registry
}

const createAbortSignal = (): {
  signal: AbortSignal
  abort: () => void
} => {
  if (typeof AbortController === 'function') {
    const controller = new AbortController()
    return { signal: controller.signal, abort: () => controller.abort() }
  }
  // Minimal fallback for runtimes without AbortController. It behaves like an
  // un-abortable signal; cancellation still drops the result through the
  // generation guard, it just cannot interrupt the underlying fetch.
  const signal = {
    aborted: false,
    onabort: null,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return false
    }
  } as unknown as AbortSignal
  return { signal, abort: () => {} }
}

export interface AcquirePageRequestOptions<Data> {
  cache: Cache
  /** Serialized page key identifying the cursor. */
  pageKey: string
  /** Un-serialized page argument (cursor). */
  pageArg: Arguments
  /** Generation of the run acquiring the request. */
  generation: number
  /** Starts the fetch. May receive an abort signal for cancellation. */
  startFetch: (signal: AbortSignal) => Promise<Data>
}

/**
 * Acquire the request bound to a page key, starting the fetch only if no
 * equivalent *in-flight* request already exists. Because the registry entry is
 * written synchronously before any `await`, two acquisitions dispatched in the
 * same tick for the same cursor always observe the same request, so the
 * fetcher runs at most once per cursor at a time and the page is committed at
 * most once. A `duplicated` acquisition joins the existing run as an
 * additional consumer. Settled entries are evicted immediately, so a later
 * forced revalidation starts a fresh fetch rather than reusing stale work.
 */
export const acquirePageRequest = <Data>(
  options: AcquirePageRequestOptions<Data>
): { request: InfinitePageRequest<Data>; duplicated: boolean } => {
  const registry = getRegistry(options.cache)
  const existing = registry.get(options.pageKey) as
    | InfinitePageRequest<Data>
    | undefined

  if (existing) {
    // An in-flight request is always shared, even for forced revalidations —
    // the whole point of the registry is that one cursor never fetches twice
    // concurrently. A forced acquisition only starts fresh after settlement,
    // and settled entries have already been evicted, so reaching here means
    // the request is still pending.
    existing.consumers.add(options.generation)
    return { request: existing, duplicated: true }
  }

  const { signal, abort } = createAbortSignal()
  const request: InfinitePageRequest<Data> = {
    key: options.pageKey,
    cursor: options.pageArg,
    generation: options.generation,
    settled: false,
    consumers: new Set([options.generation]),
    abort,
    // The stored promise never rejects: the settlement outcome (data or
    // error) is always read back from the request object, so every consumer
    // can await it safely and recover from a shared failure.
    promise: undefined as unknown as Promise<Data>
  }

  const evict = () => {
    if (registry.get(options.pageKey) === request) {
      registry.delete(options.pageKey)
    }
  }

  // Register synchronously *before* starting the async work, closing the
  // microtask window in which two concurrent acquisitions could both miss the
  // entry and start duplicate fetches.
  registry.set(options.pageKey, request)

  let settled: Promise<Data>
  try {
    settled = Promise.resolve(options.startFetch(signal))
  } catch (err) {
    // A synchronously throwing fetcher is normalised into a rejected promise,
    // matching the async path so consumers only ever await `request.promise`.
    settled = Promise.reject(err)
  }

  request.promise = settled.then(
    data => {
      request.data = data
      request.settled = true
      return data
    },
    error => {
      request.error = error
      request.settled = true
      // Rethrow through the shared promise so sequential runs that await the
      // request directly keep the failure semantics of a plain fetch.
      throw error
    }
  ).finally(evict) as Promise<Data>

  return { request, duplicated: false }
}

/**
 * Release a run's interest in a page request. When the last consumer leaves a
 * still-pending request (e.g. its run was cancelled) the underlying fetch is
 * aborted and the registry entry removed. Settled requests are left untouched
 * so their single commit stays valid.
 */
export const releasePageRequest = (
  cache: Cache,
  pageKey: string,
  generation: number,
  abortPending = true
): InfinitePageRequest | undefined => {
  const registry = infinitePageRequests.get(cache)
  const request = registry?.get(pageKey)
  if (!request) return undefined

  request.consumers.delete(generation)
  if (abortPending && !request.settled && request.consumers.size === 0) {
    request.abort?.()
    registry!.delete(pageKey)
  }
  return request
}

/** Abort and forget every uncommitted page request registered on a cache. */
export const abortAllPageRequests = (cache: Cache): InfinitePageRequest[] => {
  const registry = infinitePageRequests.get(cache)
  if (!registry) return []
  const pending: InfinitePageRequest[] = []
  for (const request of registry.values()) {
    if (!request.settled) {
      request.abort?.()
      pending.push(request)
    }
  }
  registry.clear()
  return pending
}
