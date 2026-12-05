import { screen } from '@testing-library/react'
import { act } from 'react'
import useSWR from 'swr'
import {
  nextTick as waitForNextTick,
  focusOn,
  createKey,
  renderWithConfig
} from './utils'

const focusWindow = () => focusOn(window)
const dispatchWindowEvent = event =>
  act(async () => {
    window.dispatchEvent(new Event(event))
  })

describe('useSWR - offline', () => {
  it('should not revalidate when offline', async () => {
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

    // simulate offline
    await waitForNextTick()
    await dispatchWindowEvent('offline')

    // trigger focus revalidation
    await focusWindow()

    // should not be revalidated
    screen.getByText('data: 0')
  })

  it('should revalidate immediately when becoming online', async () => {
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

    // go offline first, then back online to create a real reconnection edge.
    // Flush the deferred `offline` dispatch before going back online.
    await waitForNextTick()
    await dispatchWindowEvent('offline')
    await waitForNextTick()
    await dispatchWindowEvent('online')

    // should be revalidated
    await screen.findByText('data: 1')
  })

  it('should only revalidate once for repeated online events of a single reconnection', async () => {
    let value = 0

    const key = createKey()
    function Page() {
      const { data } = useSWR(key, () => value++, {
        dedupingInterval: 0
      })
      return <div>data: {data}</div>
    }

    renderWithConfig(<Page />)
    screen.getByText('data:')
    await screen.findByText('data: 0')

    await waitForNextTick()
    await dispatchWindowEvent('offline')
    await waitForNextTick()
    await act(async () => {
      window.dispatchEvent(new Event('online'))
      window.dispatchEvent(new Event('online'))
    })

    await screen.findByText('data: 1')
    // the second `online` event without another offline edge is a no-op
    screen.getByText('data: 1')
  })
})
