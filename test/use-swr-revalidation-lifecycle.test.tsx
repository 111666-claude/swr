import { fireEvent, screen, createEvent } from '@testing-library/react'
import { act, useState, StrictMode } from 'react'
import useSWR from 'swr'
import {
  createKey,
  createResponse,
  sleep,
  nextTick,
  focusOn,
  renderWithConfig,
  renderWithGlobalCache
} from './utils'

const focusWindow = () => focusOn(window)

describe('useSWR - revalidation lifecycle hardening', () => {
  it('coalesces focus and reconnect triggers of the same generation into one fetch', async () => {
    let fetches = 0
    const key = createKey()
    function Page() {
      const { data } = useSWR(
        key,
        async () => {
          fetches++
          return 'v' + fetches
        },
        {
          dedupingInterval: 0,
          focusThrottleInterval: 0
        }
      )
      return <div>data:{data ?? 'none'}</div>
    }

    renderWithConfig(<Page />)
    await screen.findByText('data:v1')
    expect(fetches).toBe(1)
    await nextTick()

    // A focus and a reconnect fired together (same task) must be merged.
    await act(async () => {
      fireEvent.focus(window)
      fireEvent(window, createEvent('offline', window))
      fireEvent(window, createEvent('online', window))
    })

    await screen.findByText('data:v2')
    expect(fetches).toBe(2)
  })

  it('dedupes the same key across multiple mounted hooks on a single focus', async () => {
    let fetches = 0
    const key = createKey()
    function Page() {
      const { data: a } = useSWR(
        key,
        async () => {
          fetches++
          return fetches
        },
        { dedupingInterval: 0, focusThrottleInterval: 0 }
      )
      const { data: b } = useSWR(
        key,
        async () => {
          fetches++
          return fetches
        },
        { dedupingInterval: 0, focusThrottleInterval: 0 }
      )
      return (
        <div>
          {a},{b}
        </div>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText('1,1')
    expect(fetches).toBe(1)

    await nextTick()
    await focusWindow()
    await act(() => sleep(30))

    expect(fetches).toBe(2)
  })

  it('drops the in-flight request marker when the last hook unmounts so a remount starts fresh', async () => {
    const key = createKey()
    // The request never settles, mimicking an offline burst that kills the
    // connection before a response arrives.
    const hangingFetcher = jest.fn(() => new Promise<string>(() => {}))
    function Page() {
      const { data, isLoading, isValidating } = useSWR(key, hangingFetcher, {
        dedupingInterval: 60000
      })
      return (
        <div>
          {data ?? 'none'}:{isLoading ? 'loading' : 'idle'}:
          {isValidating ? 'v' : 'nv'}
        </div>
      )
    }

    const { unmount } = renderWithGlobalCache(<Page />)
    screen.getByText('none:loading:v')
    expect(hangingFetcher).toHaveBeenCalledTimes(1)

    unmount()
    await act(() => sleep(20))

    // A fresh mount with the same key must start its own request instead of
    // inheriting the dead promise and staying in a permanent loading state.
    renderWithGlobalCache(<Page />)
    await act(() => sleep(20))
    screen.getByText('none:loading:v')
    expect(hangingFetcher).toHaveBeenCalledTimes(2)
  })

  it('does not double fetch under StrictMode when the effect re-runs synchronously', async () => {
    const key = createKey()
    const fetcher = jest.fn(
      () => new Promise<string>(resolve => setTimeout(() => resolve('v'), 30))
    )
    function Page() {
      const { data } = useSWR(key, fetcher, { dedupingInterval: 60000 })
      return <div>data:{data ?? 'none'}</div>
    }

    renderWithGlobalCache(
      <StrictMode>
        <Page />
      </StrictMode>
    )
    await act(() => sleep(50))
    await screen.findByText('data:v')
    // StrictMode remounts the effect once, but the in-flight request must be
    // shared rather than torn down and restarted.
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('keeps the in-flight request alive while another hook on the key stays mounted', async () => {
    const key = createKey()
    let resolveFn: (v: string) => void = () => {}
    const slowFetcher = jest.fn(
      () =>
        new Promise<string>(resolve => {
          resolveFn = resolve
        })
    )
    function Item() {
      const { data } = useSWR(key, slowFetcher, { dedupingInterval: 60000 })
      return <div>item:{data ?? 'none'}</div>
    }
    function App() {
      const [showSecond, setShowSecond] = useState(true)
      return (
        <div>
          <Item />
          {showSecond ? <Item /> : null}
          <button onClick={() => setShowSecond(false)}>remove</button>
        </div>
      )
    }

    renderWithGlobalCache(<App />)
    expect(slowFetcher).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByText('remove'))
    await act(() => sleep(10))

    // The surviving hook still owns the request: resolving it must populate
    // the shared cache without issuing another fetch.
    await act(() => {
      resolveFn('resolved')
      return sleep(20)
    })
    await screen.findByText('item:resolved')
    expect(slowFetcher).toHaveBeenCalledTimes(1)
  })

  it('clears the orphaned marker when the last remaining hook unmounts, even if it did not start the request', async () => {
    const key = createKey()
    const hangingFetcher = jest.fn(() => new Promise<string>(() => {}))
    function Item({ id }: { id: string }) {
      const { isLoading } = useSWR(key, hangingFetcher, {
        dedupingInterval: 60000
      })
      return (
        <div>
          {id}:{isLoading ? 'loading' : 'idle'}
        </div>
      )
    }
    function App({ showA, showB }: { showA: boolean; showB: boolean }) {
      return (
        <div>
          {showA ? <Item id="a" /> : null}
          {showB ? <Item id="b" /> : null}
        </div>
      )
    }

    const { rerender } = renderWithGlobalCache(
      <App showA={true} showB={true} />
    )
    expect(hangingFetcher).toHaveBeenCalledTimes(1)

    // The hook that started the request (A) unmounts first; B only
    // deduplicated it and stays mounted, so the request must stay alive.
    rerender(<App showA={false} showB={true} />)
    await act(() => sleep(20))
    screen.getByText('b:loading')
    expect(hangingFetcher).toHaveBeenCalledTimes(1)

    // Once B (the last subscriber) unmounts too, the orphaned marker is
    // dropped so a fresh mount starts its own request instead of inheriting
    // the never-settling promise.
    rerender(<App showA={false} showB={false} />)
    await act(() => sleep(20))
    renderWithGlobalCache(<App showA={true} showB={false} />)
    await act(() => sleep(20))
    expect(hangingFetcher).toHaveBeenCalledTimes(2)
  })

  it('recovers from a failed request with old data kept and loading ended on reconnect', async () => {
    const key = createKey()
    let shouldFail = false
    function Page() {
      const { data, error, isLoading } = useSWR(
        key,
        async () => {
          if (shouldFail) throw new Error('offline boom')
          return 'fresh'
        },
        { dedupingInterval: 0, errorRetryCount: 0 }
      )
      return (
        <div>
          {data ?? 'none'}:{error ? 'err' : 'ok'}:
          {isLoading ? 'loading' : 'idle'}
        </div>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText('fresh:ok:idle')

    // A failing revalidation must keep the old data and end the loading state.
    shouldFail = true
    await act(async () => {
      fireEvent(window, createEvent('offline', window))
    })
    await nextTick()
    await act(async () => {
      fireEvent(window, createEvent('online', window))
    })
    await act(() => sleep(30))
    screen.getByText('fresh:err:idle')

    // Once connectivity is truly restored, the next edge revalidates again.
    shouldFail = false
    await act(async () => {
      fireEvent(window, createEvent('offline', window))
    })
    await nextTick()
    await act(async () => {
      fireEvent(window, createEvent('online', window))
    })
    await screen.findByText('fresh:ok:idle')
    expect(screen.queryByText(/err/)).toBeNull()
  })

  it('manual revalidate stays independent of the coalesced event revalidation', async () => {
    const key = createKey()
    let fetches = 0
    function Page() {
      const { data, mutate } = useSWR(key, async () => 'v' + ++fetches, {
        dedupingInterval: 0
      })
      return <button onClick={() => mutate()}>data:{data ?? 'none'}</button>
    }

    renderWithConfig(<Page />)
    await screen.findByText('data:v1')

    // Manual revalidation is not part of the event-generation merge.
    fireEvent.click(screen.getByText('data:v1'))
    await screen.findByText('data:v2')
    expect(fetches).toBe(2)
  })

  it('reconnects only once even when duplicate online events are dispatched', async () => {
    const key = createKey()
    let fetches = 0
    function Page() {
      const { data } = useSWR(key, async () => 'v' + ++fetches, {
        dedupingInterval: 0
      })
      return <div>data:{data ?? 'none'}</div>
    }

    renderWithConfig(<Page />)
    await screen.findByText('data:v1')
    await nextTick()

    await act(async () => {
      fireEvent(window, createEvent('offline', window))
      fireEvent(window, createEvent('online', window))
      fireEvent(window, createEvent('online', window))
    })
    await act(() => sleep(40))

    // Initial fetch plus a single revalidation for the whole reconnection.
    expect(fetches).toBe(2)
    screen.getByText('data:v2')
  })

  it('ignores a stray online event that does not follow an offline one', async () => {
    const key = createKey()
    let fetches = 0
    function Page() {
      const { data } = useSWR(key, async () => 'v' + ++fetches, {
        dedupingInterval: 0
      })
      return <div>data:{data ?? 'none'}</div>
    }

    renderWithConfig(<Page />)
    await screen.findByText('data:v1')
    await nextTick()

    // Already connected: an `online` event without a preceding `offline` is
    // not a reconnection and must not revalidate.
    await act(async () => {
      fireEvent(window, createEvent('online', window))
    })
    await act(() => sleep(40))

    expect(fetches).toBe(1)
    screen.getByText('data:v1')
  })

  it('keeps direct dispatch semantics for a custom initReconnect', async () => {
    const key = createKey()
    let fetches = 0
    let reconnect: () => void = () => {}
    function Page() {
      const { data } = useSWR(key, async () => 'v' + ++fetches, {
        dedupingInterval: 0
      })
      return <div>data:{data ?? 'none'}</div>
    }

    // A custom initializer (e.g. React Native) does not rely on the window
    // `online`/`offline` edge bookkeeping; every callback still revalidates.
    renderWithConfig(<Page />, {
      initReconnect(cb) {
        reconnect = cb
        return () => {}
      }
    })
    await screen.findByText('data:v1')

    // Two callbacks in separate tasks: each must dispatch a revalidation,
    // proving the default edge guard does not gate custom initializers.
    await act(async () => {
      reconnect()
      await sleep(20)
      reconnect()
      await sleep(20)
    })

    expect(fetches).toBe(3)
  })

  it('does not leave a half-updated state when cancelled and repeated quickly', async () => {
    const key = createKey()
    function Page() {
      const { data, isLoading, mutate } = useSWR(
        key,
        (v: string) => createResponse(v, { delay: 30 }),
        { dedupingInterval: 0 }
      )
      return (
        <div>
          <span>{data ?? 'none'}</span>
          <span>{isLoading ? 'loading' : 'idle'}</span>
          <button onClick={() => mutate('a')}>a</button>
          <button onClick={() => mutate('b')}>b</button>
        </div>
      )
    }

    renderWithConfig(<Page />)
    screen.getByText('none')
    fireEvent.click(screen.getByText('a'))
    fireEvent.click(screen.getByText('b'))
    // The latest mutation wins; no intermediate value is observable.
    await screen.findByText('b')
    await act(() => sleep(40))
    screen.getByText('b')
    screen.getByText('idle')
  })
})
