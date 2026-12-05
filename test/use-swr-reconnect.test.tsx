import { screen, fireEvent, createEvent } from '@testing-library/react'
import { act } from 'react'
import useSWR from 'swr'
import {
  nextTick as waitForNextTick,
  renderWithConfig,
  createKey,
  mockVisibilityHidden
} from './utils'

const goOffline = () =>
  act(async () => {
    fireEvent(window, createEvent('offline', window))
  })
const goOnline = () =>
  act(async () => {
    fireEvent(window, createEvent('online', window))
  })

describe('useSWR - reconnect', () => {
  it('should revalidate on reconnect by default', async () => {
    let value = 0
    const key = createKey()
    function Page() {
      const { data } = useSWR(key, () => value++, {
        dedupingInterval: 0
      })
      return <div>data: {data}</div>
    }

    renderWithConfig(<Page />)
    // hydration
    screen.getByText('data:')
    // mount
    await screen.findByText('data: 0')

    await waitForNextTick()

    // trigger reconnect. Flush the deferred `offline` dispatch first so the
    // following `online` event is observed as a genuine reconnection edge.
    await goOffline()
    await waitForNextTick()
    await goOnline()

    await screen.findByText('data: 1')
  })

  it("shouldn't revalidate on reconnect when revalidateOnReconnect is false", async () => {
    let value = 0

    const key = createKey()
    function Page() {
      const { data } = useSWR(key, () => value++, {
        dedupingInterval: 0,
        revalidateOnReconnect: false
      })
      return <div>data: {data}</div>
    }

    renderWithConfig(<Page />)
    // hydration
    screen.getByText('data:')

    // mount
    await screen.findByText('data: 0')

    await waitForNextTick()

    // trigger reconnect. Flush the deferred `offline` dispatch first so the
    // following `online` event is observed as a genuine reconnection edge.
    await goOffline()
    await waitForNextTick()
    await goOnline()

    // should not be revalidated
    screen.getByText('data: 0')
  })

  it("shouldn't revalidate on reconnect when isOnline is returning false", async () => {
    let value = 0

    const key = createKey()
    function Page() {
      const { data } = useSWR(key, () => value++, {
        dedupingInterval: 0,
        isOnline: () => false
      })
      return <div>data: {data}</div>
    }

    renderWithConfig(<Page />)
    // hydration
    screen.getByText('data:')

    // mount
    await screen.findByText('data: 0')

    await waitForNextTick()

    // trigger reconnect. Flush the deferred `offline` dispatch first so the
    // following `online` event is observed as a genuine reconnection edge.
    await goOffline()
    await waitForNextTick()
    await goOnline()

    // should not be revalidated
    screen.getByText('data: 0')
  })

  it("shouldn't revalidate on reconnect if invisible", async () => {
    let value = 0

    const key = createKey()
    function Page() {
      const { data } = useSWR(key, () => value++, {
        dedupingInterval: 0,
        isOnline: () => false
      })
      return <div>data: {data}</div>
    }

    renderWithConfig(<Page />)
    // hydration
    screen.getByText('data:')

    // mount
    await screen.findByText('data: 0')

    await waitForNextTick()

    const resetVisibility = mockVisibilityHidden()

    // trigger reconnect. Flush the deferred `offline` dispatch first so the
    // following `online` event is observed as a genuine reconnection edge.
    await goOffline()
    await waitForNextTick()
    await goOnline()

    // should not be revalidated
    screen.getByText('data: 0')

    resetVisibility()
  })
})
