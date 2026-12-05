import { useMutationTransaction } from 'swr/mutation'
import {
  mutateTransaction,
  runMutationTransaction,
  MutationTransactionCancelledError
} from 'swr/_internal'
import type {
  Arguments,
  MutationTransactionStep,
  MutationTransactionResult,
  MutationTransactionSettledResult,
  MutationTransactionStatus,
  MutationTransactionDuplicate
} from 'swr/_internal'
import { expectType } from './utils'

// The default-cache-bound function accepts the ordered step list and options
// and returns the four-variant result union; callers narrow on `status`.
export async function checkMutateTransaction() {
  const steps: MutationTransactionStep<number, { id: string }>[] = [
    {
      key: ['list', 1],
      optimisticData: { id: 'optimistic' },
      run: (resolvedKey, context) => {
        expectType<Arguments>(resolvedKey)
        expectType<AbortSignal>(context.signal)
        expectType<number>(context.generation)
        return Promise.resolve(42)
      }
    }
  ]

  const result = await mutateTransaction(steps, {
    dedupKey: 'list-edit',
    signal: new AbortController().signal,
    onStep: outcome => {
      expectType<number>(outcome.index)
      expectType<string>(outcome.key)
    }
  })

  expectType<MutationTransactionResult>(result)
  if (result.status === 'success') {
    expectType<true>(result.ok)
    expectType<unknown[]>(result.results)
  } else if (result.status === 'failed') {
    expectType<false>(result.ok)
    expectType<unknown>(result.error)
    expectType<number>(result.failedAt)
    expectType<string[]>(result.compensatedKeys)
    expectType<string[]>(result.unrecoveredKeys)
  } else if (result.status === 'cancelled') {
    expectType<false>(result.ok)
    expectType<unknown>(result.reason)
    expectType<string[]>(result.compensatedKeys)
  } else {
    expectType<MutationTransactionDuplicate>(result)
    expectType<Promise<MutationTransactionSettledResult>>(result.outcome)
    result.cancel()
  }
}

export async function checkRunOnCache(
  cache: Parameters<typeof runMutationTransaction>[0]
) {
  const result = await runMutationTransaction(cache, [
    { key: 'a', run: () => 1 },
    { key: 'b', run: async () => 'two' }
  ])
  expectType<MutationTransactionResult>(result)
}

export function useCheckMutationTransaction() {
  const tx = useMutationTransaction<[number, string]>([
    { key: 'a', run: async () => 1 },
    { key: 'b', run: async () => 'two' }
  ])

  expectType<'idle' | 'running' | MutationTransactionSettledResult['status']>(
    tx.status
  )
  expectType<boolean>(tx.isMutating)
  expectType<number>(tx.submissionCount)
  expectType<boolean>(tx.lastDuplicated)

  void tx.execute().then(result => {
    expectType<MutationTransactionSettledResult<[number, string]>>(result)
    if (result.ok) {
      expectType<[number, string]>(result.results)
    }
  })
  tx.cancel()
  tx.reset()

  // Call-time steps and options overrides are accepted.
  void tx.execute({
    steps: [{ key: 'c', optimisticData: 'x' }],
    dedupKey: 'override'
  })
}

export function checkStatusUnion(status: MutationTransactionStatus) {
  if (status === 'duplicate') {
    expectType<'duplicate'>(status)
  }
}

export function checkErrorClass() {
  const error = new MutationTransactionCancelledError()
  expectType<Error>(error)
}
