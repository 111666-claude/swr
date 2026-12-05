// We have to several type castings here because `useSWRInfinite` is a special
// hook where `key` and return type are not like the normal `useSWR` types.

import { useRef, useCallback } from 'react'
import type { SWRConfig } from '../index'
import useSWR from '../index'
import {
  isUndefined,
  isFunction,
  UNDEFINED,
  createCacheHelper,
  useIsomorphicLayoutEffect,
  serialize,
  withMiddleware,
  INFINITE_PREFIX,
  SWRGlobalState,
  cache as defaultCache
} from '../_internal'
import type {
  BareFetcher,
  SWRHook,
  MutatorCallback,
  Middleware,
  GlobalState,
  Arguments
} from '../_internal'
import type {
  SWRInfiniteConfiguration,
  SWRInfiniteResponse,
  SWRInfiniteHook,
  SWRInfiniteKeyLoader,
  SWRInfiniteFetcher,
  SWRInfiniteCacheValue,
  SWRInfiniteCompareFn,
  SWRInfiniteKeyedMutator,
  SWRInfiniteMutatorOptions,
  SWRInfiniteSetSizeResult
} from './types'
import { useSyncExternalStore } from 'use-sync-external-store/shim'
import { getFirstPageKey } from './serialize'
import {
  acquirePageRequest,
  releasePageRequest,
  abortAllPageRequests
} from './page-request'

const EMPTY_PROMISE = Promise.resolve() as Promise<undefined>

export { unstable_serialize } from './serialize'

// Internal marker thrown when a run is superseded (cancelled, retried or the
// key changed) before it could commit. It is swallowed by the fetcher so it
// never reaches SWR's error state or its onErrorRetry machinery.
const STALE_RUN = Symbol('swr.infinite.stale-run')
class StaleRunError extends Error {
  [STALE_RUN] = true
}
const makeStaleRunError = () => new StaleRunError('stale infinite page run')
const isStaleRunError = (err: unknown): err is StaleRunError =>
  !!err && typeof err === 'object' && STALE_RUN in err

// Raised on the bridges of runs aborted by `cancel()`, so callers awaiting a
// `setSize()` promise get a rejection they can distinguish from a fetch
// failure and recover the still-committed list.
const CANCELLED_RUN = Symbol('swr.infinite.cancelled-run')
class CancelledRunError extends Error {
  [CANCELLED_RUN] = true
  setSizeResult?: SWRInfiniteSetSizeResult
}
const makeCancelledRunError = () =>
  new CancelledRunError('infinite page run cancelled')
const isCancelledRunError = (err: unknown): err is CancelledRunError =>
  !!err && typeof err === 'object' && CANCELLED_RUN in err

export const infinite = (<Data, Error>(useSWRNext: SWRHook) =>
  (
    getKey: SWRInfiniteKeyLoader,
    fn: BareFetcher<Data> | null,
    config: Omit<typeof SWRConfig.defaultValue, 'fetcher'> &
      Omit<SWRInfiniteConfiguration<Data, Error>, 'fetcher'>
  ) => {
    const didMountRef = useRef<boolean>(false)
    const {
      cache,
      initialSize = 1,
      revalidateAll = false,
      persistSize = false,
      revalidateFirstPage = true,
      revalidateOnMount = false,
      parallel = false
    } = config
    const [, , , PRELOAD] = SWRGlobalState.get(defaultCache) as GlobalState

    // The serialized key of the first page. This key will be used to store
    // metadata of this SWR infinite hook.
    let infiniteKey: string | undefined
    try {
      infiniteKey = getFirstPageKey(getKey)
      if (infiniteKey) infiniteKey = INFINITE_PREFIX + infiniteKey
    } catch (err) {
      // Not ready yet.
    }

    const [get, set, subscribeCache] = createCacheHelper<
      Data,
      SWRInfiniteCacheValue<Data, any>
    >(cache, infiniteKey)

    // The committed page size (`_l`) is the source of truth. `_p` is the
    // provisional size a still-running `setSize` extension heads towards; the
    // hook renders it optimistically but rolls back to `_l` on failure or
    // cancellation, so a failed extension can never overwrite loaded pages.
    const readDisplayedSize = useCallback((): number => {
      const state = get()
      if (!isUndefined(state._p)) return state._p
      return isUndefined(state._l) ? initialSize : state._l
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cache, infiniteKey, initialSize])

    const getSnapshot = useCallback(
      () => readDisplayedSize(),
      [readDisplayedSize]
    )
    useSyncExternalStore(
      useCallback(
        (callback: () => void) => {
          if (infiniteKey)
            return subscribeCache(infiniteKey, () => {
              callback()
            })
          return () => {}
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [cache, infiniteKey]
      ),
      getSnapshot,
      getSnapshot
    )

    const resolvePageSize = useCallback((): number => {
      const cachedPageSize = get()._l
      return isUndefined(cachedPageSize) ? initialSize : cachedPageSize

      // `cache` isn't allowed to change during the lifecycle
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [infiniteKey, initialSize])
    // keep the last page size to restore it with the persistSize option
    const lastPageSizeRef = useRef<number>(resolvePageSize())

    // When the page key changes, we reset the page size if it's not persisted
    useIsomorphicLayoutEffect(() => {
      if (!didMountRef.current) {
        didMountRef.current = true
        return
      }

      if (infiniteKey) {
        // A key change starts a new page lineage: discard every uncommitted
        // request of the previous lineage before resetting the size.
        abortAllPageRequests(cache)
        // If the key has been changed, we keep the current page size if persistSize is enabled
        // Otherwise, we reset the page size to cached pageSize
        set({
          _l: persistSize ? lastPageSizeRef.current : resolvePageSize(),
          _p: UNDEFINED
        })
      }

      // `initialSize` isn't allowed to change during the lifecycle
    }, [infiniteKey, cache])

    // Bridges a run generation to a promise that settles when the fetcher bound
    // to that generation finishes, so `setSize` can await the actual page work.
    const runBridgesRef = useRef<
      Map<
        number,
        {
          resolve: () => void
          reject: (err: unknown) => void
          promise: Promise<void>
        }
      >
    >(new Map())

    // The `setSize` run currently in flight. Repeated triggers for the same
    // target size join it instead of submitting a duplicate run.
    const pendingRunRef = useRef<{
      size: number
      generation: number
      result: Promise<SWRInfiniteSetSizeResult<Data>>
    } | null>(null)

    // Needs to check didMountRef during mounting, not in the fetcher
    const shouldRevalidateOnMount = revalidateOnMount && !didMountRef.current

    // Bump and return the run generation. Every page-fetch run binds itself to
    // the value it captures on start; pages committed by an older generation
    // are stale (superseded by a retry, key change or cancellation) and get
    // discarded.
    const nextGeneration = useCallback((): number => {
      const generation = (get()._g || 0) + 1
      set({ _g: generation })
      return generation
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [infiniteKey, cache])

    // The `setSize` run currently in flight. Repeated triggers for the same
    // target size join it instead of submitting a duplicate run. The bridge
    // maps a run generation to a promise that settles when the fetcher bound
    // to that generation finishes, so `setSize` awaits the actual page work
    // rather than a mutate promise that can resolve early.
    const openRunBridge = useCallback((generation: number) => {
      const bridges = runBridgesRef.current
      if (bridges.has(generation)) return
      let resolve!: () => void
      let reject!: (err: unknown) => void
      const promise = new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
      // A bridge rejection must never surface as an unhandled rejection when
      // no caller is awaiting it; callers attach their own handler on await.
      promise.catch(() => {})
      bridges.set(generation, { resolve, reject, promise })
    }, [])

    const settleRunBridge = useCallback(
      (generation: number, error?: unknown) => {
        const bridges = runBridgesRef.current
        const bridge = bridges.get(generation)
        if (!bridge) return
        bridges.delete(generation)
        if (error) bridge.reject(error)
        else bridge.resolve()
      },
      []
    )

    // Read the committed page list straight from the individual page cache
    // entries, in index order. Used to build recoverable results without
    // relying on a possibly stale aggregate value.
    const readCommittedPages = useCallback((): Data[] | undefined => {
      const size = resolvePageSize()
      const pages: Data[] = []
      let previousPageData = null
      for (let i = 0; i < size; ++i) {
        const [pageKey] = serialize(getKey(i, previousPageData))
        if (!pageKey) break
        const pageData = cache.get(pageKey)?.data
        if (isUndefined(pageData)) break
        pages.push(pageData as Data)
        previousPageData = pageData
      }
      return pages
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cache, infiniteKey, resolvePageSize])

    // Actual SWR hook to load all pages in one fetcher.
    const swr = useSWRNext(
      infiniteKey,
      async key => {
        // get the revalidate context
        const forceRevalidateAll = get()._i
        const shouldRevalidatePage = get()._r
        // Capture the cache's unload generation (bumped by every `unload()`
        // call) so page responses that resolve after an unload are not
        // written back to the cleared cache.
        const globalState = SWRGlobalState.get(cache) as GlobalState
        const unloadGeneration = globalState[8]
        const unloadedDuringRequest = () => globalState[8] !== unloadGeneration
        set({ _r: UNDEFINED })

        // Bind this run to a fresh generation and snapshot its target size.
        // Background revalidations (`mutate()`, focus, polling) reuse the
        // committed size; `setSize` has already stored its target in `_p`.
        const runGeneration = nextGeneration()
        openRunBridge(runGeneration)
        const provisionalSize = get()._p
        const pageSize = isUndefined(provisionalSize)
          ? resolvePageSize()
          : provisionalSize

        const [getCache] = createCacheHelper<
          Data,
          SWRInfiniteCacheValue<Data[], any>
        >(cache, key)
        const cacheData = getCache().data

        const isLiveRun = () =>
          !unloadedDuringRequest() && get()._g === runGeneration

        // Pages are appended into this array strictly by index, so the
        // resulting list always has a stable page order even when requests
        // settle out of order. The array grows only up to the last reachable
        // page (a falsy page key stops pagination without leaving holes).
        const data: Data[] = []
        const acquiredPageKeys: string[] = []

        const fetchPage = async (
          index: number,
          pageKey: string,
          pageArg: Arguments
        ): Promise<Data> => {
          // Created synchronously while the cache is guaranteed to be bound;
          // the setters below become no-ops if the provider's global state is
          // torn down (unmount/unload) before this page settles.
          const [getSWRCache, setSWRCache] = createCacheHelper<
            Data,
            SWRInfiniteCacheValue<Data, any>
          >(cache, pageKey)
          const cacheStillBound = () => !!SWRGlobalState.get(cache)

          const { request, duplicated } = acquirePageRequest<Data>({
            cache,
            pageKey,
            pageArg,
            generation: runGeneration,
            startFetch: async signal => {
              const hasPreloadedRequest = pageKey in PRELOAD
              if (!hasPreloadedRequest) {
                // The fetcher may opt into cancellation through the signal;
                // fetchers that ignore it still get their late result
                // discarded by the generation guard below. Extra arguments
                // are ignored by existing single-argument fetchers.
                return await fn!(pageArg, { signal })
              }
              const req = PRELOAD[pageKey]
              // delete the preload cache key before resolving it
              // in case there's an error
              delete PRELOAD[pageKey]
              // get the page data from the preload cache
              return await req
            }
          })
          if (!duplicated) acquiredPageKeys.push(pageKey)

          let pageData: Data
          try {
            pageData = await request.promise
          } catch (err) {
            releasePageRequest(cache, pageKey, runGeneration)
            throw err
          }

          // The cache was unloaded/unmounted while this page was in flight:
          // never write back into the cleared or unbound store, and don't
          // append to this run.
          if (unloadedDuringRequest() || !cacheStillBound()) {
            releasePageRequest(cache, pageKey, runGeneration)
            throw makeStaleRunError()
          }

          // Generation guard at the page level, not the run level. Each page
          // cache entry remembers the generation that last committed it
          // (`_g`); an older run only writes when no newer run has committed
          // this page yet, so a late response can never overwrite fresher
          // data. A superseded run still keeps the value in its own returned
          // array instead of blanking the whole list.
          const committedGeneration = getSWRCache()._g || 0
          if (runGeneration >= committedGeneration) {
            setSWRCache({ data: pageData, _k: pageArg, _g: runGeneration })
          }
          data[index] = pageData
          releasePageRequest(cache, pageKey, runGeneration, false)
          return pageData
        }

        let previousPageData = null
        try {
          const revalidators: { index: number; run: () => Promise<Data> }[] =
            []
          for (let i = 0; i < pageSize; ++i) {
            const [pageKey, pageArg] = serialize(
              getKey(i, parallel ? null : previousPageData)
            )

            if (!pageKey) {
              // `pageKey` is falsy, stop fetching new pages.
              break
            }

            // Get the cached page data.
            const pageData = cache.get(pageKey)?.data as Data
            // should fetch (or revalidate) if:
            // - `revalidateAll` is enabled
            // - `mutate()` called
            // - the cache is missing
            // - it's the first page and it's not the initial render
            // - `revalidateOnMount` is enabled and it's on mount
            // - cache for that page has changed
            const shouldFetchPage =
              revalidateAll ||
              forceRevalidateAll ||
              isUndefined(pageData) ||
              (revalidateFirstPage && !i && !isUndefined(cacheData)) ||
              shouldRevalidateOnMount ||
              (cacheData &&
                !isUndefined(cacheData[i]) &&
                !config.compare(cacheData[i], pageData))
            if (
              fn &&
              (typeof shouldRevalidatePage === 'function'
                ? shouldRevalidatePage(pageData, pageArg)
                : shouldFetchPage)
            ) {
              if (parallel) {
                const index = i
                revalidators.push({
                  index,
                  run: () => fetchPage(index, pageKey, pageArg)
                })
              } else {
                const resolved = await fetchPage(i, pageKey, pageArg)
                previousPageData = resolved
              }
            } else {
              data[i] = pageData
              if (!parallel) previousPageData = pageData
            }
          }

          // flush all revalidations in parallel
          if (parallel) {
            // Track the order requests actually settle in, so the first
            // failure (not the first page index) is surfaced — matching the
            // behaviour of racing parallel fetches.
            let settleOrder = 0
            const outcomes = await Promise.allSettled(
              revalidators.map(item =>
                item
                  .run()
                  .then(
                    value => ({ item, value }),
                    reason => ({ item, reason })
                  )
                  .then(outcome => ({ ...outcome, order: settleOrder++ }))
              )
            )
            let firstFailure: { order: number; reason: unknown } | undefined
            for (const outcome of outcomes) {
              const result = outcome.status === 'fulfilled' ? outcome.value : undefined
              if (!result) continue
              if ('value' in result) {
                data[result.item.index] = result.value
              } else if (!isStaleRunError(result.reason)) {
                if (!firstFailure || result.order < firstFailure.order) {
                  firstFailure = { order: result.order, reason: result.reason }
                }
              }
            }
            if (firstFailure) throw firstFailure.reason
          }
        } catch (err) {
          if (isStaleRunError(err)) {
            // Superseded before committing: leave the existing list and size
            // untouched. The provisional size is owned/rolled back by the
            // winning run or the canceller. This run itself still completes
            // (its late pages are simply not the winning commit).
            settleRunBridge(runGeneration)
            return cacheData || []
          }

          // A real fetch failure: release requests this run still holds so a
          // later retry can restart them, and roll back the provisional size
          // so the failure keeps (never overwrites) the committed list.
          for (const pageKey of acquiredPageKeys) {
            releasePageRequest(cache, pageKey, runGeneration)
          }
          if (!unloadedDuringRequest()) {
            set({ _p: UNDEFINED })
          }
          settleRunBridge(runGeneration, err)
          throw err
        }

        // once we executed the data fetching based on the context, clear the
        // context. Skipped after an unload so the cleared meta entry isn't
        // re-created.
        if (!unloadedDuringRequest()) {
          set({ _i: UNDEFINED })
          // Only the live run promotes its provisional size to the committed
          // size. A superseded run (a newer setSize/cancel took over) returns
          // its pages for the promise resolution but leaves the size to the
          // winning run, so it can never shrink or roll back a newer target.
          if (isLiveRun()) {
            set({ _l: pageSize, _p: UNDEFINED })
            lastPageSizeRef.current = pageSize
          }
        }

        settleRunBridge(runGeneration)
        // return the data
        return data
      },
      config
    )

    const mutate = useCallback(
      // eslint-disable-next-line func-names
      function <T = Data[]>(
        data?:
          | undefined
          | Data[]
          | Promise<Data[] | undefined>
          | MutatorCallback<Data[]>,
        opts?: undefined | boolean | SWRInfiniteMutatorOptions<Data[], T>
      ) {
        // When passing as a boolean, it's explicitly used to disable/enable
        // revalidation.
        const options =
          typeof opts === 'boolean' ? { revalidate: opts } : opts || {}

        // Default to true.
        const shouldRevalidate = options.revalidate !== false

        // It is possible that the key is still falsy.
        if (!infiniteKey) return EMPTY_PROMISE
        if (shouldRevalidate) {
          if (!isUndefined(data)) {
            // We only revalidate the pages that are changed
            set({ _i: false, _r: options.revalidate })
          } else {
            // Calling `mutate()`, we revalidate all pages
            set({ _i: true, _r: options.revalidate })
          }
        }

        return arguments.length
          ? swr.mutate(data, { ...options, revalidate: shouldRevalidate })
          : swr.mutate()
      },
      // swr.mutate is always the same reference
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [infiniteKey, cache]
    )

    // Extend the SWR API

    const setSize = useCallback(
      (arg: number | ((size: number) => number)) => {
        // It is possible that the key is still falsy.
        if (!infiniteKey) return EMPTY_PROMISE

        let size
        if (isFunction(arg)) {
          size = arg(resolvePageSize())
        } else if (typeof arg == 'number') {
          size = arg
        }
        if (typeof size != 'number') return EMPTY_PROMISE

        // A repeated trigger for the same target size while that run is still
        // in flight joins the existing run: no duplicate run is submitted and
        // both callers observe the same outcome.
        const pending = pendingRunRef.current
        if (pending && pending.size === size) {
          return pending.result.then(r => r.data)
        }

        const [, changeSize] = createCacheHelper<
          Data,
          SWRInfiniteCacheValue<Data, any>
        >(cache, infiniteKey)
        // Store the provisional target size. The fetcher binds a generation
        // to it; on failure or cancellation `_p` is cleared and the displayed
        // size falls back to the committed `_l`.
        changeSize({ _p: size })
        lastPageSizeRef.current = size

        // Calculate the page data after the size change.
        const data: Data[] = []
        const [getInfiniteCache] = createCacheHelper<
          Data,
          SWRInfiniteCacheValue<Data[], any>
        >(cache, infiniteKey)
        let previousPageData = null
        let allCached = true
        for (let i = 0; i < size; ++i) {
          const [pageKey] = serialize(getKey(i, previousPageData))
          const [getCache] = createCacheHelper<
            Data,
            SWRInfiniteCacheValue<Data, any>
          >(cache, pageKey)
          // Get the cached page data.
          const pageData = pageKey ? getCache().data : UNDEFINED

          // Call `mutate` with infinte cache data if we can't get it from the page cache.
          if (isUndefined(pageData)) {
            allCached = false
            break
          }

          data.push(pageData)
          previousPageData = pageData
        }

        // Trigger the revalidation. The fetcher bumps the generation and
        // reuses the bridge opened below for that generation; awaiting the
        // bridge settles only once the actual page work for this target size
        // is done, rather than on the mutate promise's early resolution.
        const runGeneration = (get()._g || 0) + 1
        // Pre-open the bridge so it exists regardless of when the fetcher
        // schedules; `openRunBridge` is idempotent for the same generation.
        openRunBridge(runGeneration)
        const bridge = runBridgesRef.current.get(runGeneration)!
        // Kick off the revalidation. Its completion is tracked through the
        // bridge below, not this promise (which can resolve before the fetch).
        const mutation = allCached
          ? mutate(data)
          : mutate(getInfiniteCache().data)

        // The fetcher reuses this exact bridge (its `nextGeneration()` produces
        // `runGeneration`), so awaiting it tracks the real page work. As a
        // safety net against a run that never schedules its fetcher (e.g. a
        // falsy key skipping revalidation), also resolve once the mutation
        // itself settles and no bridge settlement is pending.
        const awaitRun = async (): Promise<void> => {
          // If the bridge was settled synchronously (already gone), just await
          // the mutation so the promise never hangs.
          if (!runBridgesRef.current.has(runGeneration)) {
            await mutation.catch(() => undefined)
            return
          }
          await bridge.promise
        }

        const result: Promise<SWRInfiniteSetSizeResult<Data>> = awaitRun().then(
          () => {
            const duplicated = (get()._g || 0) > runGeneration
            pendingRunRef.current = null
            return {
              success: true,
              cancelled: false,
              duplicated,
              data: readCommittedPages(),
              size: resolvePageSize()
            }
          },
          (error): SWRInfiniteSetSizeResult<Data> => {
            pendingRunRef.current = null
            // A cancellation already attached a recoverable, distinguishable
            // result (cancelled: true). A plain fetch failure keeps the
            // previously committed list and size; the provisional size has
            // already been rolled back inside the fetcher. Rethrow either way
            // so the legacy promise contract (rejection on failure) holds.
            if (isCancelledRunError(error) && error.setSizeResult) {
              throw error
            }
            const failure: SWRInfiniteSetSizeResult<Data> = {
              success: false,
              cancelled: false,
              duplicated: false,
              data: readCommittedPages(),
              size: resolvePageSize()
            }
            throw Object.assign(error, { setSizeResult: failure })
          }
        )

        pendingRunRef.current = {
          size,
          generation: runGeneration,
          result
        }
        // Keep the legacy return shape (a promise of the page array), while
        // the richer outcome is reachable on the rejection's `setSizeResult`.
        return result.then(r => r.data)
      },
      // exclude getKey from the dependencies, which isn't allowed to change during the lifecycle
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [infiniteKey, cache, mutate, resolvePageSize, readCommittedPages]
    )

    // Cancel the run in flight. Only uncommitted pages are affected: each
    // shared request is aborted (or its late response discarded), the
    // provisional size rolls back to the committed size, and the already
    // loaded list is preserved. When nothing is in flight it is a successful
    // no-op, so callers can tell a real cancellation apart from an idle call.
    const cancel = useCallback(
      async (): Promise<SWRInfiniteSetSizeResult<Data>> => {
        const committedSize = resolvePageSize()
        const idleResult = (): SWRInfiniteSetSizeResult<Data> => ({
          success: true,
          cancelled: false,
          duplicated: false,
          data: readCommittedPages(),
          size: committedSize
        })

        if (!infiniteKey) return idleResult()

        const aborted = abortAllPageRequests(cache)
        // `pendingRunRef` is `null` (not the SWR `UNDEFINED` sentinel) when
        // idle, so compare against `null` explicitly rather than `isUndefined`.
        const hadPendingRun =
          get()._p !== UNDEFINED ||
          pendingRunRef.current !== null ||
          aborted.length > 0
        pendingRunRef.current = null

        // Nothing uncommitted to interrupt: report the idle no-op without
        // bumping the generation, so a settled list is left completely alone.
        if (!hadPendingRun) return idleResult()

        // Start a fresh generation so any response of the cancelled run that
        // is already resolving fails the generation guard and cannot commit.
        const generation = nextGeneration()
        set({ _p: UNDEFINED, _g: generation })

        // Reject every still-open run bridge so callers awaiting a `setSize()`
        // promise don't hang; they receive a distinguishable cancellation
        // error carrying the recoverable, still-committed list.
        const cancelError = makeCancelledRunError()
        const cancelledResult: SWRInfiniteSetSizeResult<Data> = {
          success: false,
          cancelled: true,
          duplicated: false,
          data: readCommittedPages(),
          size: committedSize
        }
        Object.assign(cancelError, { setSizeResult: cancelledResult })
        for (const [, bridge] of runBridgesRef.current) {
          bridge.reject(cancelError)
        }
        runBridgesRef.current.clear()

        // Let aborted fetches settle so callers awaiting `cancel()` observe
        // the stable, recovered list rather than an intermediate one.
        await Promise.all(
          aborted.map(request =>
            (request.promise as Promise<Data>).catch(() => UNDEFINED)
          )
        )

        return cancelledResult
      },
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [infiniteKey, cache, resolvePageSize, readCommittedPages, nextGeneration]
    )

    // Use getter functions to avoid unnecessary re-renders caused by triggering
    // all the getters of the returned swr object.
    return {
      size: readDisplayedSize(),
      setSize,
      cancel,
      mutate,
      get data() {
        return swr.data
      },
      get error() {
        return swr.error
      },
      get isValidating() {
        return swr.isValidating
      },
      get isLoading() {
        return swr.isLoading
      }
    }
  }) as unknown as Middleware

const useSWRInfinite = withMiddleware(useSWR, infinite) as SWRInfiniteHook

export default useSWRInfinite

export {
  SWRInfiniteConfiguration,
  SWRInfiniteResponse,
  SWRInfiniteHook,
  SWRInfiniteKeyLoader,
  SWRInfiniteFetcher,
  SWRInfiniteCompareFn,
  SWRInfiniteKeyedMutator,
  SWRInfiniteMutatorOptions,
  SWRInfiniteSetSizeResult
}
