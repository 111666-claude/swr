import { screen, render, act } from '@testing-library/react'
import { StrictMode } from 'react'
import useSWR, { SWRConfig, useSWRConfig } from 'swr'
import {
  getHydrationCoordinator,
  peekHydrationCoordinator
} from 'swr/_internal'
import { createKey, createResponse, sleep } from './utils'

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
}

const deferred = <T = void,>(): Deferred<T> => {
  let resolve!: Deferred<T>['resolve']
  let reject!: Deferred<T>['reject']
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = (ms = 5) => act(async () => sleep(ms))

/**
 * Renders a hook tree backed by a fresh Map cache and a `cacheData`
 * snapshot. Returns the cache, the coordinator bound to it and a handle to
 * the captured `unload` function.
 */
function renderHydrationTree({
  key,
  cacheData,
  fetcher
}: {
  key: string
  cacheData: Record<string, unknown>
  fetcher?: jest.Mock
}) {
  const cache = new Map<string, any>()
  let unload: ((options?: { revalidate?: boolean }) => void) | undefined

  function Page() {
    const { data, error, isLoading, isValidating } = useSWR<string>(
      key,
      fetcher ?? null,
      { dedupingInterval: 0 }
    )
    const config = useSWRConfig()
    unload = config.unload
    return (
      <div>
        <div data-testid="state">
          data:{String(data)} | error:{error?.message ?? 'none'} | loading:
          {String(isLoading)} | validating:{String(isValidating)}
        </div>
      </div>
    )
  }

  const utils = render(
    <SWRConfig value={{ provider: () => cache, cacheData }}>
      <Page />
    </SWRConfig>
  )

  return {
    ...utils,
    cache,
    get coordinator() {
      return getHydrationCoordinator(cache)
    },
    unload: () => unload as NonNullable<typeof unload>
  }
}

describe('useSWR - server prefetch / client hydration race hardening', () => {
  it('observes the success terminal of a promised server snapshot', async () => {
    const key = createKey()
    const snapshot = deferred<string>()
    const tree = renderHydrationTree({
      key,
      cacheData: { [key]: snapshot.promise }
    })

    await flush()
    expect(tree.coordinator.activeCount()).toBe(1)

    await act(async () => {
      snapshot.resolve('server-data')
      await sleep(5)
    })

    await screen.findByText(
      'data:server-data | error:none | loading:false | validating:false'
    )

    const terminal = tree.coordinator.latestTerminal(key)
    expect(terminal).toMatchObject({
      key,
      status: 'success',
      committed: true,
      data: 'server-data'
    })
    expect(tree.cache.get(key)?.data).toBe('server-data')
    expect(tree.coordinator.activeCount()).toBe(0)
  })

  it('surfaces a rejected snapshot as the external error and records failure', async () => {
    const key = createKey()
    const snapshot = deferred<string>()
    const tree = renderHydrationTree({
      key,
      cacheData: { [key]: snapshot.promise }
    })

    await flush()
    const error = new Error('server snapshot failed')
    await act(async () => {
      snapshot.reject(error)
      await sleep(5)
    })

    await screen.findByText(
      'data:undefined | error:server snapshot failed | loading:false | validating:false'
    )

    const terminal = tree.coordinator.latestTerminal(key)
    expect(terminal?.status).toBe('failure')
    expect(terminal?.error).toBe(error)
    expect(tree.cache.get(key)?.error).toBe(error)
  })

  it('cancels a pending hydration on unload, keeps the empty cache and records cancelled', async () => {
    const key = createKey()
    const snapshot = deferred<string>()
    const tree = renderHydrationTree({
      key,
      cacheData: { [key]: snapshot.promise }
    })

    await flush(10)
    expect(tree.coordinator.activeCount()).toBe(1)

    await act(async () => {
      tree.unload()({ revalidate: false })
      await sleep(10)
    })

    const terminal = tree.coordinator.latestTerminal(key)
    expect(terminal?.status).toBe('cancelled')
    expect(terminal?.committed).toBe(false)
    expect(tree.cache.size).toBe(0)
    expect(tree.coordinator.activeCount()).toBe(0)
    expect(tree.coordinator.queuedCount()).toBe(0)

    // The canceled snapshot resolving later must not write anything back.
    await act(async () => {
      snapshot.resolve('late server data')
      await sleep(10)
    })
    expect(tree.cache.size).toBe(0)
    screen.getByText(/data:undefined/)
  })

  it('never lets an old snapshot overwrite data written manually on the client', async () => {
    const key = createKey()
    const snapshot = deferred<string>()
    const clientFetcher = jest.fn(() =>
      createResponse('client-fetch', { delay: 100 })
    )
    const onDiscarded = jest.fn()
    const cache = new Map<string, any>()

    function Page() {
      const { data, isLoading, isValidating } = useSWR<string>(
        key,
        clientFetcher,
        { dedupingInterval: 0 }
      )
      return (
        <div>
          data:{String(data)} | loading:{String(isLoading)} | validating:
          {String(isValidating)}
        </div>
      )
    }

    render(
      <SWRConfig
        value={{
          provider: () => cache,
          cacheData: { [key]: snapshot.promise },
          onDiscarded
        }}
      >
        <Page />
      </SWRConfig>
    )

    // The snapshot is adopted as the in-flight request; the client fetcher
    // must not be called while the server snapshot is usable.
    await screen.findByText('data:undefined | loading:true | validating:true')
    expect(clientFetcher).not.toHaveBeenCalled()

    // A direct manual cache write (bypassing SWR mutation markers) lands
    // while the old snapshot is still in flight.
    act(() => {
      cache.set(key, { data: 'client-changed' })
    })

    await act(async () => {
      snapshot.resolve('old-server-data')
      await sleep(10)
    })

    // The client data wins and the loading markers are cleared.
    await screen.findByText(
      'data:client-changed | loading:false | validating:false'
    )
    expect(cache.get(key)?.data).toBe('client-changed')
    expect(onDiscarded).toHaveBeenCalledWith(key)
    expect(clientFetcher).not.toHaveBeenCalled()

    const coordinator = getHydrationCoordinator(cache)
    const terminal = coordinator.latestTerminal(key)
    expect(terminal).toMatchObject({
      status: 'success',
      committed: false,
      discardReason: 'cache-data-changed'
    })
    expect(coordinator.activeCount()).toBe(0)
  })

  it('discards a stale snapshot version when a newer snapshot commits first', async () => {
    const key = createKey()
    const oldSnapshot = deferred<string>()
    const cache = new Map<string, any>()

    function Page() {
      const { data } = useSWR<string>(key, null)
      return <div>data:{String(data)}</div>
    }

    function Root({ cacheData }: { cacheData: Record<string, unknown> }) {
      return (
        <SWRConfig value={{ provider: () => cache, cacheData }}>
          <Page />
        </SWRConfig>
      )
    }

    const { rerender } = render(
      <Root cacheData={{ [key]: oldSnapshot.promise }} />
    )
    await flush(10)

    // A new server snapshot (new version) is delivered and resolves with a
    // plain value while the old one is still pending.
    rerender(<Root cacheData={{ [key]: 'new-data' }} />)
    await screen.findByText('data:new-data')

    // The old snapshot resolves afterwards; it must be safely discarded.
    await act(async () => {
      oldSnapshot.resolve('old-data')
      await sleep(10)
    })

    screen.getByText('data:new-data')
    expect(cache.get(key)?.data).toBe('new-data')

    const coordinator = getHydrationCoordinator(cache)
    const records = coordinator.terminals(key)
    const committed = records.filter(record => record.committed)
    expect(committed).toHaveLength(1)
    expect(committed[0].data).toBe('new-data')
    expect(
      records.some(record => record.discardReason === 'stale-snapshot-version')
    ).toBe(true)
  })

  it('hydrates the same snapshot version idempotently across two hooks', async () => {
    const key = createKey()
    const cache = new Map<string, any>()

    function Item({ id }: { id: string }) {
      const { data } = useSWR<string>(key, null)
      return <div data-testid={id}>item:{String(data)}</div>
    }

    render(
      <SWRConfig
        value={{ provider: () => cache, cacheData: { [key]: 'shared-data' } }}
      >
        <Item id="a" />
        <Item id="b" />
      </SWRConfig>
    )

    await screen.findAllByText('item:shared-data')
    expect(screen.getAllByText('item:shared-data')).toHaveLength(2)

    const coordinator = getHydrationCoordinator(cache)
    const committed = coordinator.terminals(key).filter(t => t.committed)
    expect(committed).toHaveLength(1)
    expect(committed[0]).toMatchObject({
      status: 'success',
      data: 'shared-data'
    })
  })

  it('keeps hydration idempotent under StrictMode effect replay', async () => {
    const key = createKey()
    const cache = new Map<string, any>()

    function Page() {
      const { data } = useSWR<string>(key, null)
      return <div>strict:{String(data)}</div>
    }

    render(
      <SWRConfig
        value={{ provider: () => cache, cacheData: { [key]: 'strict-data' } }}
      >
        <StrictMode>
          <Page />
        </StrictMode>
      </SWRConfig>
    )

    await screen.findByText('strict:strict-data')
    const coordinator = getHydrationCoordinator(cache)
    const committed = coordinator.terminals(key).filter(t => t.committed)
    expect(committed).toHaveLength(1)
    expect(cache.get(key)?.data).toBe('strict-data')
  })

  it('allows a client refetch after unload cancels the snapshot and keeps close semantics', async () => {
    const key = createKey()
    const pendingSnapshot = deferred<string>()
    const clientFetcher = jest.fn(() =>
      createResponse('client-after-unload', { delay: 10 })
    )
    const cache = new Map<string, any>()
    let unload!: (options?: { revalidate?: boolean }) => void

    function Page() {
      const { data } = useSWR<string>(key, clientFetcher, {
        dedupingInterval: 0
      })
      unload = useSWRConfig().unload
      return <div>data:{String(data)}</div>
    }

    render(
      <SWRConfig
        value={{
          provider: () => cache,
          cacheData: { [key]: pendingSnapshot.promise }
        }}
      >
        <Page />
      </SWRConfig>
    )

    await screen.findByText('data:undefined')
    expect(clientFetcher).not.toHaveBeenCalled()

    // Default unload clears the cache AND revalidates mounted hooks. The
    // consumed snapshot is not reused; the real client fetcher runs.
    await act(async () => {
      unload()
      await sleep(5)
    })

    await screen.findByText('data:client-after-unload')
    expect(clientFetcher).toHaveBeenCalledTimes(1)
    expect(cache.get(key)?.data).toBe('client-after-unload')

    // Let the abandoned snapshot settle; it must not overwrite the refetch.
    await act(async () => {
      pendingSnapshot.resolve('stale-snapshot')
      await sleep(20)
    })
    screen.getByText('data:client-after-unload')
    expect(cache.get(key)?.data).toBe('client-after-unload')
  })

  it('disposes the coordinator when a custom cache provider unmounts', () => {
    const caches: Map<string, any>[] = []

    function Probe({ id }: { id: string }) {
      useSWR<string>(`hydration-dispose-${id}`, null)
      return <div>probe-{id}</div>
    }

    for (let i = 0; i < 5; i++) {
      const cache = new Map<string, any>()
      caches.push(cache)
      const { unmount } = render(
        <SWRConfig
          value={{
            provider: () => cache,
            cacheData: { [`hydration-dispose-${i}`]: 'v' }
          }}
        >
          <Probe id={String(i)} />
        </SWRConfig>
      )
      unmount()
    }

    for (const cache of caches) {
      expect(peekHydrationCoordinator(cache)).toBeUndefined()
    }
  })

  it('stays compatible with a manually seeded cache and a normal fetcher', async () => {
    const key = createKey()
    const cache = new Map<string, any>([[key, { data: 'manual-seed' }]])
    const fetcher = jest.fn(() => createResponse('fresh', { delay: 10 }))

    function Page() {
      const { data } = useSWR<string>(key, fetcher, { dedupingInterval: 0 })
      return <div>manual:{String(data)}</div>
    }

    render(
      <SWRConfig value={{ provider: () => cache }}>
        <Page />
      </SWRConfig>
    )

    // The manually seeded value is shown immediately; the background
    // revalidation still refreshes it through the normal pipeline.
    await screen.findByText('manual:fresh')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(cache.get(key)?.data).toBe('fresh')
    // No cacheData was configured, so no hydration terminals exist.
    expect(getHydrationCoordinator(cache).terminals(key)).toHaveLength(0)
  })
})
