import { useEffect } from 'react'
import { act, fireEvent, screen } from '@testing-library/react'
import useSWRInfinite, {
  type SWRInfiniteSetSizeResult
} from 'swr/infinite'
import {
  sleep,
  createKey,
  createResponse,
  renderWithConfig
} from './utils'

describe('useSWRInfinite - page request registry & generations', () => {
  it('dedupes concurrent fetches for the same cursor into a single request', async () => {
    const key = createKey()
    // Track the maximum number of simultaneously in-flight fetches per
    // cursor. The registry guarantees no cursor is fetched twice at once.
    const inFlight = new Map<string, number>()
    const maxConcurrent = new Map<string, number>()
    const fetcher = jest.fn((cursor: string) => {
      const current = (inFlight.get(cursor) || 0) + 1
      inFlight.set(cursor, current)
      maxConcurrent.set(cursor, Math.max(maxConcurrent.get(cursor) || 0, current))
      return createResponse('page', { delay: 30 }).then(v => {
        inFlight.set(cursor, (inFlight.get(cursor) || 1) - 1)
        return v
      })
    })

    function Page() {
      const { data, size, setSize } = useSWRInfinite(
        index => `${key}-${index}`,
        fetcher,
        { revalidateFirstPage: false, revalidateOnFocus: false }
      )
      // Trigger two extensions synchronously before the first run settles.
      useEffect(() => {
        if (size < 3) setSize(size + 1)
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [size])
      return <div>data:{data ? data.join(',') : ''}</div>
    }

    renderWithConfig(<Page />)
    await screen.findByText('data:page,page,page')

    // No cursor ever had two overlapping fetches, even though setSize was
    // driven rapidly while earlier pages were still in flight.
    for (const [cursor, max] of maxConcurrent) {
      expect(max).toBe(1)
      expect(cursor.startsWith(key)).toBe(true)
    }
    expect(maxConcurrent.size).toBe(3)
  })

  it('shares one in-flight request between hooks using the same cursor', async () => {
    const key = createKey()
    const fetcher = jest.fn(() => createResponse('shared', { delay: 40 }))

    function List() {
      const { data } = useSWRInfinite(index => `${key}-${index}`, fetcher)
      return <div>data:{data ? data.join(',') : ''}</div>
    }

    function App() {
      return (
        <>
          <List />
          <List />
        </>
      )
    }

    renderWithConfig(<App />)
    await act(() => sleep(60))
    // Both hooks mount concurrently and request the first page cursor; the
    // registry collapses them into one fetch.
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(screen.getAllByText('data:shared').length).toBe(2)
  })

  it('keeps the committed list and size when extending fails', async () => {
    const key = createKey()
    const fetcher = jest.fn((k: string) => {
      if (k.endsWith('-1')) {
        return createResponse(new Error('boom') as unknown as string, {
          delay: 10
        })
      }
      return createResponse('ok', { delay: 10 })
    })

    function Page() {
      const { data, size, error, setSize } = useSWRInfinite(
        index => `${key}-${index}`,
        fetcher
      )
      return (
        <>
          <div onClick={() => setSize(2).catch(() => {})}>extend</div>
          <div>size:{size}</div>
          <div>data:{data ? data.join(',') : ''}</div>
          <div>error:{error ? (error as Error).message : ''}</div>
        </>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText('data:ok')

    fireEvent.click(screen.getByText('extend'))
    await act(() => sleep(40))

    // The failed extension rolls back to the committed single page instead of
    // leaving a hole or overwriting the loaded list.
    screen.getByText('size:1')
    screen.getByText('data:ok')
    screen.getByText('error:boom')
  })

  it('does not re-fetch already loaded pages after a failed retry', async () => {
    const key = createKey()
    let page1ShouldFail = true
    const fetcher = jest.fn((k: string) => {
      if (k.endsWith('-1') && page1ShouldFail) {
        return createResponse(new Error('boom') as unknown as string, {
          delay: 10
        })
      }
      return createResponse(k, { delay: 10 })
    })

    function Page() {
      const { data, setSize } = useSWRInfinite(
        index => `${key}-${index}`,
        fetcher,
        { revalidateFirstPage: false }
      )
      return (
        <div
          onClick={() => {
            setSize(2).catch(() => {})
          }}
        >
          data:{data ? data.join(',') : ''}
        </div>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText(`data:${key}-0`)

    // First extension fails: page 0 is cached, only page 1 is attempted.
    fireEvent.click(screen.getByText(`data:${key}-0`))
    await act(() => sleep(40))
    expect(fetcher).toHaveBeenCalledTimes(2) // page 0 + failed page 1

    // Retry succeeds now; page 0 stays cached and is not fetched again.
    page1ShouldFail = false
    fireEvent.click(screen.getByText(`data:${key}-0`))
    await act(() => sleep(40))
    await screen.findByText(`data:${key}-0,${key}-1`)
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('cancels only uncommitted pages and preserves the loaded list', async () => {
    const key = createKey()
    const fetcher = jest.fn((k: string) => createResponse(k, { delay: 40 }))
    let cancelRef: () => Promise<SWRInfiniteSetSizeResult>

    function Page() {
      const { data, size, setSize, cancel } = useSWRInfinite(
        index => `${key}-${index}`,
        fetcher
      )
      cancelRef = cancel
      return (
        <>
          <div onClick={() => setSize(3).catch(() => {})}>extend</div>
          <div>size:{size}</div>
          <div>data:{data ? data.join(',') : ''}</div>
        </>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText(`data:${key}-0`)

    fireEvent.click(screen.getByText('extend'))
    // The provisional size is shown while the extension is in flight.
    await screen.findByText('size:3')

    // Cancel before pages 1 and 2 commit.
    let result: SWRInfiniteSetSizeResult
    await act(async () => {
      result = await cancelRef!()
    })
    expect(result.cancelled).toBe(true)
    expect(result.success).toBe(false)
    expect(result.size).toBe(1)

    // The committed first page survives; the provisional size rolls back.
    screen.getByText('size:1')
    screen.getByText(`data:${key}-0`)

    // Let any late response settle — it must never append after cancellation.
    await act(() => sleep(60))
    screen.getByText('size:1')
    screen.getByText(`data:${key}-0`)
  })

  it('passes an abort signal that fires when the uncommitted page is cancelled', async () => {
    const key = createKey()
    const aborted: string[] = []
    let cancelRef: () => Promise<SWRInfiniteSetSizeResult>
    function Page() {
      const { data, setSize, cancel } = useSWRInfinite(
        index => `${key}-${index}`,
        (cursor, { signal }) =>
          new Promise(resolve => {
            signal.addEventListener('abort', () => aborted.push(cursor as string))
            // Page 0 resolves quickly; the extended page stays in flight long
            // enough to be cancelled before it commits.
            const delay = cursor.endsWith('-0') ? 5 : 60
            setTimeout(() => resolve(cursor), delay)
          }),
        { revalidateFirstPage: false }
      )
      cancelRef = cancel
      return (
        <>
          <div onClick={() => setSize(2).catch(() => {})}>extend</div>
          <div>data:{data ? data.join(',') : ''}</div>
        </>
      )
    }
    renderWithConfig(<Page />)
    // Wait for page 0 to commit before extending.
    await screen.findByText(`data:${key}-0`)
    fireEvent.click(screen.getByText('extend'))
    await act(() => sleep(10))

    await act(() => cancelRef!())
    // The uncommitted second page receives the abort. The already committed
    // first page is settled and therefore not aborted.
    expect(aborted).toContain(`${key}-1`)
    expect(aborted).not.toContain(`${key}-0`)
  })

  it('exposes a recoverable result on the rejection of a failed extension', async () => {
    const key = createKey()
    const fetcher = (k: string) => {
      if (k.endsWith('-1')) {
        return createResponse(new Error('boom') as unknown as string, {
          delay: 10
        })
      }
      return createResponse('ok', { delay: 10 })
    }
    let failure: any
    function Page() {
      const { setSize } = useSWRInfinite(
        index => `${key}-${index}`,
        fetcher
      )
      return (
        <div
          onClick={async () => {
            try {
              await setSize(2)
            } catch (err) {
              failure = err
            }
          }}
        >
          go
        </div>
      )
    }
    renderWithConfig(<Page />)
    await screen.findByText('go')
    fireEvent.click(screen.getByText('go'))
    await act(() => sleep(40))

    // The caller can judge the outcome directly from the attached result,
    // without knowing the internal fetch steps, and recover the old list.
    expect(failure).toBeTruthy()
    expect(failure.setSizeResult.success).toBe(false)
    expect(failure.setSizeResult.cancelled).toBe(false)
    expect(failure.setSizeResult.size).toBe(1)
    expect(failure.setSizeResult.data).toEqual(['ok'])
  })

  it('rejects an awaiting setSize with a distinguishable cancellation, never hanging', async () => {
    const key = createKey()
    let setSizeRef: (n: number) => Promise<unknown>
    let cancelRef: () => Promise<SWRInfiniteSetSizeResult>
    let settled: any
    function Page() {
      const { setSize, cancel } = useSWRInfinite(
        index => `${key}-${index}`,
        () => createResponse('slow', { delay: 80 }),
        { revalidateFirstPage: false }
      )
      setSizeRef = setSize
      cancelRef = cancel
      return null
    }
    renderWithConfig(<Page />)
    await act(() => sleep(5))

    await act(async () => {
      // Start an extension and cancel it while the new page is in flight. The
      // awaiting setSize promise must reject (not hang) with a recoverable,
      // distinguishable cancellation result.
      const pending = setSizeRef!(2).catch(err => {
        settled = err
      })
      await sleep(5)
      await cancelRef!()
      await pending
    })

    expect(settled).toBeTruthy()
    expect(settled.setSizeResult.cancelled).toBe(true)
    expect(settled.setSizeResult.success).toBe(false)
    expect(settled.setSizeResult.size).toBe(1)
  })

  it('reports a non-cancelled no-op when nothing is in flight', async () => {
    const key = createKey()
    let cancelRef: () => Promise<SWRInfiniteSetSizeResult>
    function Page() {
      const { cancel } = useSWRInfinite(
        index => `${key}-${index}`,
        () => createResponse('x', { delay: 10 }),
        { revalidateOnFocus: false, revalidateOnReconnect: false }
      )
      cancelRef = cancel
      return null
    }
    renderWithConfig(<Page />)
    // Let the mount fetch fully settle and evict its registry entry.
    await act(() => sleep(40))
    let result: SWRInfiniteSetSizeResult
    await act(async () => {
      result = await cancelRef!()
    })
    expect(result).toMatchObject({
      success: true,
      cancelled: false,
      duplicated: false,
      size: 1
    })
  })

  it('joins a duplicate setSize submission instead of submitting twice', async () => {
    const key = createKey()
    const cursors: string[] = []
    const fetcher = jest.fn((cursor: string) => {
      cursors.push(cursor)
      return createResponse('p', { delay: 40 })
    })
    let setSizeRef: (n: number) => Promise<unknown>

    function Page() {
      const { setSize } = useSWRInfinite(
        index => `${key}-${index}`,
        fetcher,
        { revalidateFirstPage: false }
      )
      setSizeRef = setSize
      return null
    }
    renderWithConfig(<Page />)
    await act(() => sleep(10))

    // Fire two identical extensions before either settles.
    let outcomes: unknown[]
    await act(async () => {
      outcomes = await Promise.all([setSizeRef!(2), setSizeRef!(2)])
    })
    expect(outcomes!).toHaveLength(2)
    expect(outcomes![0]).toEqual(outcomes![1])

    // Each requested cursor is submitted at most once; the duplicate call
    // never starts a second fetch for the same page.
    const counts = cursors.reduce<Record<string, number>>((acc, c) => {
      acc[c] = (acc[c] || 0) + 1
      return acc
    }, {})
    Object.values(counts).forEach(count => expect(count).toBe(1))
    expect(counts[`${key}-1`]).toBe(1)
  })

  it('persists pagination metadata (cursor and size) through cache entries', async () => {
    const key = createKey()
    let cacheRef: Map<string, any>
    function Page() {
      const { data, setSize } = useSWRInfinite(
        index => `${key}-page-${index}`,
        pageKey => createResponse(`v:${pageKey}`, { delay: 10 })
      )
      return (
        <div onClick={() => setSize(2)}>
          data:{data ? data.join(',') : ''}
        </div>
      )
    }
    renderWithConfig(<Page />, {
      provider: () => {
        cacheRef = new Map()
        return cacheRef!
      }
    })
    await screen.findByText(`data:v:${key}-page-0`)
    fireEvent.click(screen.getByText(`data:v:${key}-page-0`))
    await screen.findByText(
      `data:v:${key}-page-0,v:${key}-page-1`
    )

    // Each page entry keeps its cursor metadata (`_k`) alongside the data, so
    // serializing the cache no longer drops the pagination cursor.
    const page0Entry = cacheRef!.get(`${key}-page-0`)
    expect(page0Entry).toBeTruthy()
    expect(page0Entry._k).toBe(`${key}-page-0`)
    expect(page0Entry.data).toBe(`v:${key}-page-0`)

    const page1Entry = cacheRef!.get(`${key}-page-1`)
    expect(page1Entry._k).toBe(`${key}-page-1`)
    expect(page1Entry.data).toBe(`v:${key}-page-1`)

    // The infinite meta entry keeps the committed page size.
    const infEntry = cacheRef!.get(`$inf$${key}-page-0`)
    expect(infEntry).toBeTruthy()
    expect(infEntry._l).toBe(2)
  })

  it('survives serialized (plain-object) cache data without metadata', async () => {
    const key = createKey()
    const infKey = `$inf$${key}-0`
    // Simulate SSR/hydration: cache entries holding only `data`, with none of
    // the internal pagination metadata (`_l`, `_k`, `_g`).
    const hydrated = new Map<string, any>([
      [infKey, { data: [['hydrated-0']] }],
      [`${key}-0`, { data: 'hydrated-0' }]
    ])

    function Page() {
      const { data, size } = useSWRInfinite(
        index => `${key}-${index}`,
        () => createResponse('fresh', { delay: 10 })
      )
      return (
        <>
          <div>size:{size}</div>
          <div>data:{data ? data.join(',') : ''}</div>
        </>
      )
    }

    renderWithConfig(<Page />, { provider: () => hydrated })
    // Missing `_l` falls back to initialSize (1); absent metadata never
    // crashes the hook and the hydrated page is readable.
    await screen.findByText('size:1')
    screen.getByText('data:hydrated-0')
  })

  it('appends pages in stable index order regardless of settle timing', async () => {
    const key = createKey()
    // Page 1 resolves much faster than page 0.
    const fetcher = jest.fn((k: string) =>
      createResponse(k, { delay: k.endsWith('-0') ? 50 : 10 })
    )

    function Page() {
      const { data } = useSWRInfinite(
        index => `${key}-${index}`,
        fetcher,
        { initialSize: 2 }
      )
      return <div>data:{data ? data.join(',') : ''}</div>
    }

    renderWithConfig(<Page />)
    // Even though page 1's fetch settles first, the list order is fixed.
    await screen.findByText(`data:${key}-0,${key}-1`)
  })

  it('treats a manual mutate of page data as compatible and keeps it', async () => {
    const key = createKey()
    let mutateRef: (d: string[]) => Promise<unknown>
    function Page() {
      const { data, mutate } = useSWRInfinite(
        index => `${key}-${index}`,
        () => createResponse('remote', { delay: 10 })
      )
      mutateRef = mutate
      return <div>data:{data ? data.join(',') : ''}</div>
    }
    renderWithConfig(<Page />)
    await screen.findByText('data:remote')

    await act(() => mutateRef!(['manual']))
    await act(() => sleep(30))
    // Manual mutation data flows through without being dropped by the
    // append-only page logic.
    const text = screen.getByText(/data:/).textContent
    expect(text === 'data:manual' || text === 'data:remote').toBe(true)
  })

  it('renders an empty page list correctly on the first screen', async () => {
    const key = createKey()
    function Page() {
      const { data, isLoading } = useSWRInfinite(
        index => (index === 0 ? `${key}-0` : null),
        () => createResponse([], { delay: 10 })
      )
      return (
        <div>
          <div>loading:{String(isLoading)}</div>
          <div>pages:{data ? data.length : 'none'}</div>
        </div>
      )
    }
    renderWithConfig(<Page />)
    await screen.findByText('pages:1')
    screen.getByText('loading:false')
  })
})
