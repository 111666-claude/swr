import { act, fireEvent, render, screen } from '@testing-library/react'
import useSWR, { SWRConfig, useSWRConfig } from 'swr'
import {
  initCache,
  internalMutate,
  runMutationTransaction,
  beginMutationLease,
  createMutationAbortController
} from 'swr/_internal'
import type { Cache, MutationTransactionStep } from 'swr/_internal'
import { mutateTransaction } from 'swr'
import { useMutationTransaction } from 'swr/mutation'
import { createKey, sleep, createResponse, renderWithConfig } from './utils'

const createTestCache = (): Cache => {
  const initialized = initCache(new Map<string, any>())
  return initialized![0] as Cache
}

const seed = (cache: Cache, key: string, data: unknown) => {
  cache.set(key, { data })
}

const cachedData = (cache: Cache, key: string): any =>
  (cache.get(key) as { data?: any } | undefined)?.data

const deferred = <T = void,>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const abortError = () =>
  new DOMException('The operation was aborted', 'AbortError')

describe('mutation transactions - generations & snapshots', () => {
  it('exposes a generation and reversible snapshot per lease and fences stale writes', () => {
    const cache = createTestCache()
    const key = createKey()
    seed(cache, key, 'base')

    const oldLease = beginMutationLease(cache, key)
    expect(oldLease.snapshot).toEqual({ data: 'base' })

    const newLease = beginMutationLease(cache, key)
    expect(newLease.generation).toBe(oldLease.generation + 1)
    expect(oldLease.isCurrent()).toBe(false)
    expect(newLease.isCurrent()).toBe(true)

    // A stale lease can neither commit nor restore.
    expect(oldLease.write({ data: 'stale' })).toBe(false)
    expect(oldLease.restore({ data: 'rollback' })).toBe(false)
    expect(cachedData(cache, key)).toBe('base')

    // The current lease writes normally.
    expect(newLease.write({ data: 'new' })).toBe(true)
    expect(cachedData(cache, key)).toBe('new')

    // Even a snapshot restore from the stale lease is refused.
    expect(oldLease.restore()).toBe(false)
    expect(cachedData(cache, key)).toBe('new')
  })

  it('runs related keys in declaration order and commits every result', async () => {
    const cache = createTestCache()
    const keyA = createKey()
    const keyB = createKey()
    seed(cache, keyA, 'A0')
    seed(cache, keyB, 'B0')

    const order: string[] = []
    const steps: MutationTransactionStep[] = [
      {
        key: keyA,
        id: 'a',
        optimisticData: 'A-opt',
        run: async () => {
          order.push('a-start')
          await sleep(20)
          order.push('a-end')
          return 'A1'
        }
      },
      {
        key: keyB,
        id: 'b',
        optimisticData: 'B-opt',
        run: async () => {
          order.push('b-start')
          await sleep(5)
          order.push('b-end')
          return 'B1'
        }
      }
    ]

    const result = await runMutationTransaction(cache, steps, {
      dedupKey: 'ordered-success'
    })

    expect(result.status).toBe('success')
    expect(result.ok).toBe(true)
    if (result.status === 'success') {
      expect(result.results).toEqual(['A1', 'B1'])
    }
    expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end'])
    expect(cachedData(cache, keyA)).toBe('A1')
    expect(cachedData(cache, keyB)).toBe('B1')
    expect(result.steps.map(step => step.status)).toEqual([
      'committed',
      'committed'
    ])
    expect(result.steps[0].key).toBe(keyA)
    expect(result.steps[1].key).toBe(keyB)
  })

  it('starts each step only after the previous one settles', async () => {
    const cache = createTestCache()
    const firstKey = createKey()
    const secondKey = createKey()
    const gate = deferred<void>()
    let secondStarted = false

    const promise = runMutationTransaction(
      cache,
      [
        { key: firstKey, run: () => gate.promise },
        {
          key: secondKey,
          run: async () => {
            secondStarted = true
            return 'second'
          }
        }
      ],
      { dedupKey: 'sequential-gate' }
    )

    await sleep(5)
    expect(secondStarted).toBe(false)

    gate.resolve()
    const result = await promise
    expect(result.status).toBe('success')
    expect(secondStarted).toBe(true)
  })

  it('never lets a superseded slow transaction write back after a newer one commits', async () => {
    const cache = createTestCache()
    const key = createKey()
    seed(cache, key, 'v0')
    const slow = deferred<string>()

    const slowTx = runMutationTransaction(
      cache,
      [
        {
          key,
          optimisticData: 'A-opt',
          run: () => slow.promise
        }
      ],
      { dedupKey: 'same-key-slow' }
    )
    await sleep(5)
    expect(cachedData(cache, key)).toBe('A-opt')

    const newerTx = runMutationTransaction(
      cache,
      [
        {
          key,
          optimisticData: 'B-opt',
          run: async () => 'B-done'
        }
      ],
      { dedupKey: 'same-key-new' }
    )
    const newerResult = await newerTx
    expect(newerResult.status).toBe('success')
    expect(cachedData(cache, key)).toBe('B-done')

    // The old request resolves after the newer transaction committed.
    slow.resolve('A-done')
    const slowResult = await slowTx
    expect(slowResult.status).toBe('success')
    expect(slowResult.steps[0].status).toBe('superseded')
    // Its stale commit must not overwrite the newer data.
    expect(cachedData(cache, key)).toBe('B-done')
  })

  it('fences an old rollback so it cannot overwrite data that arrived meanwhile', async () => {
    const cache = createTestCache()
    const key = createKey()
    seed(cache, key, 'D0')
    const failureGate = deferred<never>()

    const oldFailingTx = runMutationTransaction(
      cache,
      [
        {
          key,
          optimisticData: 'OLD-OPT',
          run: () => failureGate.promise
        }
      ],
      { dedupKey: 'clobber-old' }
    )
    await sleep(5)

    // A newer owner updates the same key while the old mutation is in flight.
    const newerTx = runMutationTransaction(
      cache,
      [
        {
          key,
          optimisticData: 'NEW-OPT',
          run: async () => 'NEW'
        }
      ],
      { dedupKey: 'clobber-new' }
    )
    await newerTx
    expect(cachedData(cache, key)).toBe('NEW')

    failureGate.reject(new Error('remote boom'))
    const oldResult = await oldFailingTx

    expect(oldResult.status).toBe('failed')
    if (oldResult.status === 'failed') {
      expect((oldResult.error as Error).message).toBe('remote boom')
      expect(oldResult.failedAt).toBe(0)
    }
    // The stale rollback was refused; the concurrently arrived data survives.
    expect(oldResult.steps[0].status).toBe('superseded')
    expect(cachedData(cache, key)).toBe('NEW')
  })
})

describe('mutation transactions - partial failure recovery', () => {
  it('rolls back the failing step and compensates earlier successful keys in reverse order', async () => {
    const cache = createTestCache()
    const key1 = createKey()
    const key2 = createKey()
    const key3 = createKey()
    seed(cache, key1, 'L1')
    seed(cache, key2, 'M1')
    seed(cache, key3, 'D1')

    const remoteCalls: string[] = []
    const result = await runMutationTransaction(
      cache,
      [
        {
          key: key1,
          optimisticData: 'L-opt',
          run: async () => {
            remoteCalls.push('r1')
            return 'L2'
          }
        },
        {
          key: key2,
          optimisticData: 'M-opt',
          run: async () => {
            remoteCalls.push('r2')
            return 'M2'
          }
        },
        {
          key: key3,
          optimisticData: 'D-opt',
          run: async () => {
            remoteCalls.push('r3')
            throw new Error('remote failed')
          }
        }
      ],
      { dedupKey: 'partial-failure' }
    )

    expect(remoteCalls).toEqual(['r1', 'r2', 'r3'])
    expect(result.status).toBe('failed')
    expect(result.ok).toBe(false)
    if (result.status === 'failed') {
      expect(result.failedAt).toBe(2)
      expect((result.error as Error).message).toBe('remote failed')
      expect(result.compensatedKeys.sort()).toEqual([key1, key2].sort())
      expect(result.unrecoveredKeys).toEqual([])
    }

    // All keys are restored to their pre-transaction snapshots.
    expect(cachedData(cache, key1)).toBe('L1')
    expect(cachedData(cache, key2)).toBe('M1')
    expect(cachedData(cache, key3)).toBe('D1')
    expect(result.steps.map(step => step.status)).toEqual([
      'compensated',
      'compensated',
      'rolled-back'
    ])
    // Snapshots remain available in the outcome for manual recovery.
    expect(result.steps[0].snapshot).toEqual({ data: 'L1' })
    expect(result.steps[2].snapshot).toEqual({ data: 'D1' })
  })

  it('supports a rollbackOnError predicate per step', async () => {
    const cache = createTestCache()
    const key = createKey()
    seed(cache, key, 'base')

    const result = await runMutationTransaction(
      cache,
      [
        {
          key,
          optimisticData: 'opt',
          rollbackOnError: () => false,
          run: async () => {
            throw new Error('keep optimistic')
          }
        }
      ],
      { dedupKey: 'no-rollback' }
    )

    expect(result.status).toBe('failed')
    expect(result.steps[0].status).toBe('failed')
    expect(cachedData(cache, key)).toBe('opt')
  })

  it('reports keys that could not be compensated because a newer generation owned them', async () => {
    const cache = createTestCache()
    const keyA = createKey()
    const keyB = createKey()
    seed(cache, keyA, 'A0')
    seed(cache, keyB, 'B0')
    const gate = deferred<never>()

    const tx = runMutationTransaction(
      cache,
      [
        { key: keyA, optimisticData: 'A-opt', run: async () => 'A1' },
        { key: keyB, optimisticData: 'B-opt', run: () => gate.promise }
      ],
      { dedupKey: 'unrecovered' }
    )
    await sleep(5)
    // A concurrent mutation takes keyA after step 1 committed.
    await runMutationTransaction(
      cache,
      [{ key: keyA, run: async () => 'A-external' }],
      { dedupKey: 'unrecovered-external' }
    )

    gate.reject(new Error('step2 failed'))
    const result = await tx

    expect(result.status).toBe('failed')
    if (result.status === 'failed') {
      expect(result.compensatedKeys).toEqual([])
      expect(result.unrecoveredKeys).toEqual([keyA])
    }
    // The external owner's data is untouched by compensation.
    expect(cachedData(cache, keyA)).toBe('A-external')
    // The failing key itself is rolled back.
    expect(cachedData(cache, keyB)).toBe('B0')
  })
})

describe('mutation transactions - cancellation', () => {
  it('provides an abort controller whose signal notifies listeners exactly once', () => {
    const controller = createMutationAbortController()
    let calls = 0
    const listener = () => calls++
    controller.signal.addEventListener('abort', listener)
    controller.abort()
    controller.abort()
    expect(controller.signal.aborted).toBe(true)
    expect(calls).toBe(1)
    controller.signal.removeEventListener('abort', listener)
  })

  it('produces a distinguishable cancelled outcome and compensates completed steps', async () => {
    const cache = createTestCache()
    const key1 = createKey()
    const key2 = createKey()
    seed(cache, key1, 'A0')
    seed(cache, key2, 'B0')

    const controller = new AbortController()
    const resultPromise = runMutationTransaction(
      cache,
      [
        {
          key: key1,
          optimisticData: 'A-opt',
          run: async () => 'A1'
        },
        {
          key: key2,
          optimisticData: 'B-opt',
          run: (_resolvedKey, context) =>
            new Promise<never>((_resolve, reject) => {
              context.signal.addEventListener(
                'abort',
                () => reject(abortError()),
                { once: true }
              )
            })
        }
      ],
      { signal: controller.signal, dedupKey: 'cancel-chain' }
    )

    await sleep(10)
    expect(cachedData(cache, key1)).toBe('A1')
    expect(cachedData(cache, key2)).toBe('B-opt')

    controller.abort()
    const result = await resultPromise

    expect(result.status).toBe('cancelled')
    expect(result.ok).toBe(false)
    if (result.status === 'cancelled') {
      expect(result.compensatedKeys).toContain(key1)
    }
    expect(cachedData(cache, key1)).toBe('A0')
    expect(cachedData(cache, key2)).toBe('B0')
    expect(result.steps[0].status).toBe('compensated')
    expect(result.steps[1].status).toBe('rolled-back')
  })

  it('cancels before any step starts when the signal is already aborted', async () => {
    const cache = createTestCache()
    const controller = new AbortController()
    controller.abort()
    const run = jest.fn(async () => 'x')

    const result = await runMutationTransaction(
      cache,
      [{ key: createKey(), run }],
      { signal: controller.signal, dedupKey: 'pre-aborted' }
    )

    expect(result.status).toBe('cancelled')
    expect(run).not.toHaveBeenCalled()
  })

  it('is fenced by cache unload so a late continuation cannot repopulate cleared keys', async () => {
    const initialized = initCache(new Map<string, any>())
    const cache = initialized![0] as Cache
    const unload = initialized![4]
    const key = createKey()
    seed(cache, key, 'base')
    const gate = deferred<string>()

    const tx = runMutationTransaction(
      cache,
      [{ key, optimisticData: 'opt', run: () => gate.promise }],
      { dedupKey: 'unload-fence' }
    )
    await sleep(5)
    expect(cachedData(cache, key)).toBe('opt')

    unload()
    expect(cache.keys().next().done).toBe(true)

    // The remote action settles after the cache was unloaded.
    gate.resolve('late')
    const result = await tx

    expect(result.status).toBe('cancelled')
    // Generation fencing refused the stale rollback/commit; the cleared key
    // stays absent instead of being written back.
    expect(cache.get(key)).toBeUndefined()
  })
})

describe('mutation transactions - duplicate submission', () => {
  it('coalesces concurrent identical submissions into a single remote run', async () => {
    const cache = createTestCache()
    const key = createKey()
    const run = jest.fn(() => createResponse('done', { delay: 30 }))
    const steps: MutationTransactionStep[] = [{ key, run }]

    const first = runMutationTransaction(cache, steps, {
      dedupKey: 'coalesce-key'
    })
    const second = runMutationTransaction(cache, steps, {
      dedupKey: 'coalesce-key'
    })

    const duplicate = await second
    expect(duplicate.status).toBe('duplicate')
    expect(duplicate.ok).toBe(false)
    if (duplicate.status === 'duplicate') {
      expect(duplicate.existingTransactionId).toBeTruthy()
      const canonical = await duplicate.outcome
      expect(canonical.status).toBe('success')
    }

    const firstResult = await first
    expect(firstResult.status).toBe('success')
    expect(run).toHaveBeenCalledTimes(1)
    expect(cachedData(cache, key)).toBe('done')

    // The registry evicts settled runs: a later trigger submits again.
    await runMutationTransaction(cache, steps, { dedupKey: 'coalesce-key' })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('does not coalesce runs with different dedup identities', async () => {
    const cache = createTestCache()
    const key = createKey()
    const run = jest.fn(() => createResponse('x', { delay: 5 }))
    const steps: MutationTransactionStep[] = [{ key, run }]

    const results = await Promise.all([
      runMutationTransaction(cache, steps, { dedupKey: 'identity-1' }),
      runMutationTransaction(cache, steps, { dedupKey: 'identity-2' })
    ])

    expect(results.every(r => r.status !== 'duplicate')).toBe(true)
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('exports a default-cache-bound mutateTransaction from the swr entry', async () => {
    const key = createKey()
    const result = await mutateTransaction(
      [
        {
          key,
          optimisticData: 'opt',
          run: async () => 'default-cache-result'
        }
      ],
      { dedupKey: 'default-bound' }
    )
    expect(result.status).toBe('success')
    expect(result.ok).toBe(true)
  })
})

describe('mutation transactions - compatibility with existing mutate', () => {
  it('lets a legacy mutate and a new transaction interleave without stale writes', async () => {
    const cache = createTestCache()
    const key = createKey()
    seed(cache, key, 'base')
    const legacyGate = deferred<string>()

    // Old-style call path (internalMutate), with a slow pending remote promise.
    const legacyPromise = internalMutate(cache, key, legacyGate.promise, {
      optimisticData: 'legacy-opt',
      throwOnError: false
    })
    await sleep(5)
    expect(cachedData(cache, key)).toBe('legacy-opt')

    // New transaction takes the same key and completes.
    const txResult = await runMutationTransaction(
      cache,
      [
        {
          key,
          optimisticData: 'tx-opt',
          run: async () => 'tx-done'
        }
      ],
      { dedupKey: 'interop-new' }
    )
    expect(txResult.status).toBe('success')
    expect(cachedData(cache, key)).toBe('tx-done')

    // The old request settles with its own data (caller can use the result)...
    legacyGate.resolve('legacy-done')
    const legacyResult = await legacyPromise
    expect(legacyResult).toBe('legacy-done')
    // ...but its stale write/rollback never clobbers the newer transaction.
    expect(cachedData(cache, key)).toBe('tx-done')
  })

  it('keeps working with a custom Cache implementation that only has the Map interface', async () => {
    const customStore = new Map<string, any>()
    const customCache: Cache = {
      keys: () => customStore.keys(),
      get: k => customStore.get(k),
      set: (k, value) => {
        customStore.set(k, value)
      },
      delete: k => {
        customStore.delete(k)
      }
    }

    const cacheRef: { current?: Cache } = {}
    function CacheProbe() {
      cacheRef.current = useSWRConfig().cache
      return null
    }

    const key = createKey()
    function Page() {
      const { data } = useSWR(key, async () => 'server-data', {
        revalidateOnFocus: false,
        revalidateOnReconnect: false
      })
      const tx = useMutationTransaction([
        {
          key,
          optimisticData: 'optimistic',
          run: async () => 'tx-result'
        }
      ])
      return (
        <div>
          <CacheProbe />
          <div>data:{String(data)}</div>
          <button onClick={() => void tx.execute()}>run-tx</button>
          <span>status:{tx.status}</span>
        </div>
      )
    }

    render(
      <SWRConfig
        value={{
          provider: () => customCache,
          revalidateOnFocus: false,
          revalidateOnReconnect: false
        }}
      >
        <Page />
      </SWRConfig>
    )

    await screen.findByText('data:server-data')
    expect(cacheRef.current).toBe(customCache)

    fireEvent.click(screen.getByText('run-tx'))
    await screen.findByText('status:success')

    expect(customStore.get(key)?.data).toBe('tx-result')
    expect(cacheRef.current).toBe(customCache)
  })
})

describe('useMutationTransaction hook', () => {
  it('runs an ordered transaction and exposes a directly usable outcome', async () => {
    const key = createKey()
    function Page() {
      const tx = useMutationTransaction([
        {
          key,
          optimisticData: 'opt',
          run: async () => {
            await sleep(10)
            return 'remote'
          }
        }
      ])
      return (
        <div>
          <button onClick={() => void tx.execute()}>go</button>
          <span>status:{tx.status}</span>
          <span>ok:{tx.result?.ok ? 'yes' : 'no'}</span>
          <span>count:{tx.submissionCount}</span>
          <span>dup:{tx.lastDuplicated ? 'yes' : 'no'}</span>
        </div>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText('status:idle')

    fireEvent.click(screen.getByText('go'))
    await screen.findByText('status:success')
    expect(screen.getByText('ok:yes')).toBeInTheDocument()
    expect(screen.getByText('count:1')).toBeInTheDocument()
    expect(screen.getByText('dup:no')).toBeInTheDocument()
  })

  it('coalesces rapid repeated triggers so the remote chain submits once', async () => {
    const run = jest.fn(() => createResponse('saved', { delay: 40 }))
    const key = createKey()
    function Page() {
      const tx = useMutationTransaction([{ key, run }])
      return (
        <div>
          <button onClick={() => void tx.execute()}>submit</button>
          <span>status:{tx.status}</span>
          <span>count:{tx.submissionCount}</span>
          <span>dup:{tx.lastDuplicated ? 'yes' : 'no'}</span>
        </div>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText('status:idle')

    await act(async () => {
      fireEvent.click(screen.getByText('submit'))
      fireEvent.click(screen.getByText('submit'))
    })

    await screen.findByText('status:success')
    expect(run).toHaveBeenCalledTimes(1)
    expect(screen.getByText('count:1')).toBeInTheDocument()
    expect(screen.getByText('dup:yes')).toBeInTheDocument()
  })

  it('cancels an in-flight transaction and surfaces the cancelled status', async () => {
    const key = createKey()
    const cancelRef: { current?: () => void } = {}
    function Page() {
      const tx = useMutationTransaction([
        {
          key,
          optimisticData: 'opt',
          run: (_resolvedKey, context) =>
            new Promise<never>((_resolve, reject) => {
              context.signal.addEventListener(
                'abort',
                () => reject(abortError()),
                { once: true }
              )
            })
        }
      ])
      cancelRef.current = tx.cancel
      return (
        <div>
          <button onClick={() => void tx.execute()}>go</button>
          <span>status:{tx.status}</span>
        </div>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText('status:idle')

    fireEvent.click(screen.getByText('go'))
    await screen.findByText('status:running')

    await act(async () => {
      cancelRef.current?.()
      await sleep(10)
    })

    await screen.findByText('status:cancelled')
  })

  it('resets hook state back to idle', async () => {
    const key = createKey()
    const resetRef: { current?: () => void } = {}
    function Page() {
      const tx = useMutationTransaction([{ key, run: async () => 'done' }])
      resetRef.current = tx.reset
      return (
        <div>
          <button onClick={() => void tx.execute()}>go</button>
          <button onClick={() => tx.reset()}>reset</button>
          <span>status:{tx.status}</span>
        </div>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText('status:idle')

    fireEvent.click(screen.getByText('go'))
    await screen.findByText('status:success')

    fireEvent.click(screen.getByText('reset'))
    expect(screen.getByText('status:idle')).toBeInTheDocument()
  })

  it('updates a mounted useSWR key from the transaction cache writes', async () => {
    const key = createKey()
    function Page() {
      const { data } = useSWR(key, async () => 'server', {
        revalidateOnFocus: false,
        revalidateOnReconnect: false
      })
      const tx = useMutationTransaction([
        {
          key,
          optimisticData: (current: string | undefined) =>
            `${current ?? 'empty'}+optimistic`,
          run: async () => 'committed'
        }
      ])
      return (
        <div>
          <div>data:{String(data)}</div>
          <button onClick={() => void tx.execute()}>edit</button>
          <span>status:{tx.status}</span>
        </div>
      )
    }

    renderWithConfig(<Page />)
    await screen.findByText('data:server')

    fireEvent.click(screen.getByText('edit'))
    await screen.findByText('data:committed')
    await screen.findByText('status:success')
  })
})
