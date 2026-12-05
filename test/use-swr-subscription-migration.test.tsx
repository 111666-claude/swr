import { screen, act } from '@testing-library/react'
import { sleep, renderWithConfig, createKey } from './utils'
import useSWRSubscription, {
  SUBSCRIPTION_PREFIX,
  SUBSCRIPTION_STATE_VERSION,
  SUBSCRIPTION_STATE_VERSION_FIELD,
  SUBSCRIPTION_VERSION_ERROR_CODE,
  SubscriptionVersionError,
  detectSubscriptionStateVersion,
  migrateSubscriptionEntry,
  inspectSubscriptionCache,
  commitSubscriptionMigration,
  rollbackSubscriptionMigration,
  getSubscriptionReadMode
} from 'swr/subscription'

const subKey = (key: string) => SUBSCRIPTION_PREFIX + key

describe('subscription cache migration', () => {
  it('should detect entry versions', () => {
    expect(detectSubscriptionStateVersion({ data: 'a' })).toBe(1)
    expect(
      detectSubscriptionStateVersion({
        [SUBSCRIPTION_STATE_VERSION_FIELD]: SUBSCRIPTION_STATE_VERSION,
        data: 'a'
      })
    ).toBe(SUBSCRIPTION_STATE_VERSION)
    expect(
      detectSubscriptionStateVersion({ [SUBSCRIPTION_STATE_VERSION_FIELD]: 99 })
    ).toBeNull()
    expect(detectSubscriptionStateVersion('not-an-object')).toBeNull()
    expect(detectSubscriptionStateVersion(null)).toBeNull()
  })

  it('should migrate a single entry in a read-only way', () => {
    const legacy = { data: 'a', error: undefined }
    const result = migrateSubscriptionEntry(subKey('k'), legacy)

    expect(result.status).toBe('outdated')
    expect(result.fromVersion).toBe(1)
    expect(result.toVersion).toBe(SUBSCRIPTION_STATE_VERSION)
    expect(result.value).toEqual({
      data: 'a',
      error: undefined,
      [SUBSCRIPTION_STATE_VERSION_FIELD]: SUBSCRIPTION_STATE_VERSION
    })
    // Read-only: the source entry is not mutated.
    expect(legacy).toEqual({ data: 'a', error: undefined })

    const current = migrateSubscriptionEntry(subKey('k'), {
      [SUBSCRIPTION_STATE_VERSION_FIELD]: SUBSCRIPTION_STATE_VERSION
    })
    expect(current.status).toBe('current')

    const unknown = migrateSubscriptionEntry(subKey('k'), {
      [SUBSCRIPTION_STATE_VERSION_FIELD]: 99,
      data: 'a'
    })
    expect(unknown.status).toBe('unmigratable')
    expect(unknown.error).toBeInstanceOf(SubscriptionVersionError)
    expect(unknown.error!.code).toBe(SUBSCRIPTION_VERSION_ERROR_CODE)
    expect(unknown.error!.foundVersion).toBe(99)
  })

  it('should produce a per-key read-only report without touching the cache', () => {
    const cache = new Map<string, any>()
    cache.set(subKey('a'), { data: 'a1' })
    cache.set(subKey('b'), {
      [SUBSCRIPTION_STATE_VERSION_FIELD]: SUBSCRIPTION_STATE_VERSION,
      data: 'b1'
    })
    cache.set(subKey('c'), {
      [SUBSCRIPTION_STATE_VERSION_FIELD]: 99,
      data: 'c1'
    })
    cache.set('unrelated', { data: 'x' })

    const before = [...cache.entries()]
    const report = inspectSubscriptionCache(cache)

    // Only subscription keys are reported.
    expect(report.entries.map(e => e.key).sort()).toEqual(
      [subKey('a'), subKey('b'), subKey('c')].sort()
    )
    const byKey = Object.fromEntries(report.entries.map(e => [e.key, e]))
    expect(byKey[subKey('a')].status).toBe('outdated')
    expect(byKey[subKey('b')].status).toBe('current')
    expect(byKey[subKey('c')].status).toBe('unmigratable')
    expect(byKey[subKey('c')].error).toBeInstanceOf(SubscriptionVersionError)
    expect(report.committed).toBe(false)
    expect(report.mode).toBe('legacy')

    // Read-only: the cache is untouched and the read path is unchanged.
    expect([...cache.entries()]).toEqual(before)
    expect(getSubscriptionReadMode(cache)).toBe('legacy')
  })

  it('should refuse to commit when any key is unmigratable', () => {
    const cache = new Map<string, any>()
    cache.set(subKey('ok'), { data: 'v1' })
    cache.set(subKey('bad'), { [SUBSCRIPTION_STATE_VERSION_FIELD]: 99 })

    const report = commitSubscriptionMigration(cache)

    expect(report.committed).toBe(false)
    expect(report.mode).toBe('legacy')
    expect(
      report.entries.find(e => e.key === subKey('bad'))!.error
    ).toBeInstanceOf(SubscriptionVersionError)

    // All-or-nothing: not even the migratable key was written, and the
    // default read path was not switched.
    expect(cache.get(subKey('ok'))).toEqual({ data: 'v1' })
    expect(getSubscriptionReadMode(cache)).toBe('legacy')
  })

  it('should commit only after full validation and switch the read path', () => {
    const cache = new Map<string, any>()
    cache.set(subKey('a'), { data: 'a1' })
    cache.set(subKey('b'), {
      [SUBSCRIPTION_STATE_VERSION_FIELD]: SUBSCRIPTION_STATE_VERSION,
      data: 'b1'
    })

    const report = commitSubscriptionMigration(cache)

    expect(report.committed).toBe(true)
    expect(report.mode).toBe('v2')
    expect(report.entries.find(e => e.key === subKey('a'))!.status).toBe(
      'migrated'
    )
    expect(report.entries.find(e => e.key === subKey('b'))!.status).toBe(
      'current'
    )

    // The payload stays top-level so old clients keep reading it.
    expect(cache.get(subKey('a'))).toEqual({
      data: 'a1',
      [SUBSCRIPTION_STATE_VERSION_FIELD]: SUBSCRIPTION_STATE_VERSION
    })
    expect(getSubscriptionReadMode(cache)).toBe('v2')
  })

  it('should roll back at runtime without a restart', async () => {
    const swrKey = createKey()
    const cache = new Map<string, any>()
    cache.set(subKey(swrKey), { data: 'legacy-data' })

    expect(commitSubscriptionMigration(cache).committed).toBe(true)
    expect(getSubscriptionReadMode(cache)).toBe('v2')

    rollbackSubscriptionMigration(cache)
    expect(getSubscriptionReadMode(cache)).toBe('legacy')

    // The old behavior still works after the rollback: the legacy entry is
    // intact and the hook keeps serving its data.
    function Page() {
      const { data } = useSWRSubscription(swrKey, () => () => {})
      return <div>{'data:' + data}</div>
    }
    renderWithConfig(<Page />, { provider: () => cache })
    await act(() => sleep(10))
    screen.getByText('data:legacy-data')
  })

  it('should surface an explicit version error instead of empty data', async () => {
    const swrKey = createKey()
    const cache = new Map<string, any>()
    cache.set(subKey(swrKey), {
      [SUBSCRIPTION_STATE_VERSION_FIELD]: 99,
      data: 'newer-client-data'
    })

    function Page() {
      const { data, error } = useSWRSubscription(swrKey, () => () => {})
      return (
        <>
          <div data-testid="data">{'data:' + data}</div>
          <div data-testid="error">
            {'error:' + (error ? error.name + ':' + error.code : '')}
          </div>
        </>
      )
    }
    renderWithConfig(<Page />, { provider: () => cache })
    await act(() => sleep(10))

    screen.getByText('data:undefined')
    screen.getByText(
      `error:SubscriptionVersionError:${SUBSCRIPTION_VERSION_ERROR_CODE}`
    )

    // The unknown entry is left untouched for a client that understands it
    // (`_k` is SWR's own serialized-key bookkeeping, not a migration write).
    expect(cache.get(subKey(swrKey))).toMatchObject({
      [SUBSCRIPTION_STATE_VERSION_FIELD]: 99,
      data: 'newer-client-data'
    })
  })

  it('should keep reading legacy entries after the commit (coexistence)', async () => {
    const swrKey = createKey()
    const cache = new Map<string, any>()
    // An old client wrote this entry; it stays v1 during the window.
    cache.set(subKey(swrKey), { data: 'from-old-client' })
    expect(commitSubscriptionMigration(cache).committed).toBe(true)

    function Page() {
      const { data } = useSWRSubscription(swrKey, () => () => {})
      return <div>{'data:' + data}</div>
    }
    renderWithConfig(<Page />, { provider: () => cache })
    await act(() => sleep(10))
    screen.getByText('data:from-old-client')
  })

  it('should stamp new writes with the version marker after commit', async () => {
    const swrKey = createKey()
    const cache = new Map<string, any>()
    expect(commitSubscriptionMigration(cache).committed).toBe(true)

    let nextFn: any
    function subscribe(_key: any, { next }: any) {
      nextFn = next
      return () => {}
    }
    function Page() {
      const { data } = useSWRSubscription(swrKey, subscribe)
      return <div>{'data:' + data}</div>
    }
    renderWithConfig(<Page />, { provider: () => cache })
    await act(() => sleep(10))
    await act(async () => {
      nextFn(undefined, 'v1')
    })

    screen.getByText('data:v1')
    expect(cache.get(subKey(swrKey))).toMatchObject({
      data: 'v1',
      [SUBSCRIPTION_STATE_VERSION_FIELD]: SUBSCRIPTION_STATE_VERSION
    })
  })

  it('should consume replayed events only once', async () => {
    const swrKey = createKey()

    let errorWrites = 0
    const cache = new Map<string, any>()
    const originalSet = cache.set.bind(cache)
    cache.set = (key: string, value: any) => {
      if (key === subKey(swrKey) && value && value.error) errorWrites++
      return originalSet(key, value)
    }

    let nextFn: any
    function subscribe(_key: any, { next }: any) {
      nextFn = next
      return () => {}
    }
    function Page() {
      const { error } = useSWRSubscription(swrKey, subscribe)
      return <div>{'error:' + (error ? error.message : '')}</div>
    }
    renderWithConfig(<Page />, { provider: () => cache })
    await act(() => sleep(10))

    // Devtools replay delivers the exact same event object again.
    const replayed = new Error('replayed')
    await act(async () => {
      nextFn(replayed)
      nextFn(replayed)
      nextFn(replayed)
    })
    screen.getByText('error:replayed')
    expect(errorWrites).toBe(1)

    // A genuine retry is a new event object and must still go through.
    await act(async () => {
      nextFn(new Error('replayed'))
    })
    expect(errorWrites).toBe(2)
  })

  it('should keep config inheritance and error recovery working', async () => {
    const swrKey = createKey()
    let nextFn: any
    function subscribe(_key: any, { next }: any) {
      nextFn = next
      return () => {}
    }
    function Page() {
      const { data, error } = useSWRSubscription(swrKey, subscribe)
      return (
        <>
          <div data-testid="data">{'data:' + data}</div>
          <div data-testid="error">
            {'error:' + (error ? error.message : '')}
          </div>
        </>
      )
    }
    // fallbackData comes from the inherited SWRConfig, not the hook.
    renderWithConfig(<Page />, { fallbackData: 'inherited-fallback' })
    screen.getByText('data:inherited-fallback')

    await act(async () => {
      nextFn(undefined, 'event-1')
    })
    screen.getByText('data:event-1')

    await act(async () => {
      nextFn(new Error('boom'))
    })
    screen.getByText('error:boom')

    // Recovery after an error still works.
    await act(async () => {
      nextFn(undefined, 'event-2')
    })
    screen.getByText('data:event-2')
    screen.getByText('error:')
  })
})
