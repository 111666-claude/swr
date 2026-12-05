import { useCallback, useRef, useState } from 'react'
import { useSWRConfig } from '../index'
import { useIsomorphicLayoutEffect } from '../_internal'
import {
  runMutationTransaction,
  createMutationAbortController
} from '../_internal/utils/mutation-transaction'
import type {
  MutationTransactionStep,
  MutationTransactionOptions,
  MutationTransactionResult,
  MutationTransactionSettledResult
} from '../_internal/utils/mutation-transaction'

/**
 * Lifecycle status of {@link useMutationTransaction}. `running` means a chain
 * is in flight; the terminal values mirror the transaction outcome statuses.
 */
export type UseMutationTransactionStatus =
  | 'idle'
  | 'running'
  | MutationTransactionSettledResult['status']

/**
 * Per-execute overrides. `steps` lets the caller build the ordered related-key
 * list at trigger time; the hook-level steps are used otherwise.
 */
export interface UseMutationTransactionExecuteOptions extends Omit<
  MutationTransactionOptions,
  'signal'
> {
  steps?: MutationTransactionStep[]
  /** Optional caller-owned abort signal; aborting it cancels the chain. */
  signal?: AbortSignal
}

export interface UseMutationTransactionResponse<Results = unknown[]> {
  /**
   * Runs the ordered transaction. Resolves to the terminal outcome
   * (`success` / `failed` / `cancelled`); a duplicate trigger is coalesced and
   * resolves to the canonical run's outcome. The returned result carries an
   * `ok` discriminant so callers can judge success without knowing the
   * internal steps.
   */
  execute: (
    options?: UseMutationTransactionExecuteOptions
  ) => Promise<MutationTransactionSettledResult<Results>>
  /** Cancels the in-flight transaction (its steps are compensated). */
  cancel: () => void
  /** Clears the hook state and cancels any in-flight transaction. */
  reset: () => void
  /** Current lifecycle status. */
  status: UseMutationTransactionStatus
  /** Whether a transaction chain is currently running. */
  isMutating: boolean
  /** The last terminal outcome. */
  result: MutationTransactionSettledResult<Results> | undefined
  /** Error of the last failed/cancelled transaction, if any. */
  error: unknown
  /** Whether the last `execute` was coalesced into an in-flight duplicate. */
  lastDuplicated: boolean
  /** Number of chains actually submitted by this hook (duplicates excluded). */
  submissionCount: number
}

interface TransactionHookState {
  status: UseMutationTransactionStatus
  result: MutationTransactionSettledResult | undefined
  error: unknown
  lastDuplicated: boolean
  submissionCount: number
}

const INITIAL_STATE: TransactionHookState = {
  status: 'idle',
  result: undefined,
  error: undefined,
  lastDuplicated: false,
  submissionCount: 0
}

/**
 * React hook for ordered, transactional mutations across related keys.
 *
 * It is the UI-facing companion of `mutateTransaction`: cache-first optimistic
 * updates, per-key generations with reversible snapshots, declaration-order
 * execution, reverse-order compensation on partial failure or cancellation,
 * and in-flight duplicate coalescing (repeated triggers submit the remote
 * steps at most once).
 *
 * @example
 * ```tsx
 * const tx = useMutationTransaction([
 *   { key: listKey, run: updateList, optimisticData: nextList },
 *   { key: metaKey, run: updateMeta, optimisticData: nextMeta }
 * ])
 *
 * const result = await tx.execute()
 * if (result.ok) {
 *   // all related keys committed
 * } else if (result.status === 'cancelled') {
 *   // user cancelled; successful steps were restored
 * } else {
 *   // result.error; result.compensatedKeys were rolled back
 * }
 * ```
 */
export function useMutationTransaction<Results = unknown[]>(
  steps?: MutationTransactionStep[],
  options?: MutationTransactionOptions
): UseMutationTransactionResponse<Results> {
  const { cache } = useSWRConfig()

  const stepsRef = useRef(steps)
  const optionsRef = useRef(options)
  useIsomorphicLayoutEffect(() => {
    stepsRef.current = steps
    optionsRef.current = options
  })

  const mountedRef = useRef(true)
  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  })

  // Bumped by `reset`; a settlement carrying an older token does not repaint.
  const resetTokenRef = useRef(0)
  // Cancels the currently canonical run (own controller for a first submit,
  // the canonical abort handle for a coalesced duplicate).
  const cancelRef = useRef<(() => void) | null>(null)

  const [state, setState] = useState<TransactionHookState>(INITIAL_STATE)

  const cancel = useCallback(() => {
    cancelRef.current?.()
  }, [])

  const reset = useCallback(() => {
    resetTokenRef.current++
    cancelRef.current?.()
    cancelRef.current = null
    if (mountedRef.current) setState(INITIAL_STATE)
  }, [])

  const execute = useCallback(
    async (
      callOptions?: UseMutationTransactionExecuteOptions
    ): Promise<MutationTransactionSettledResult<Results>> => {
      const resolvedSteps = callOptions?.steps ?? stepsRef.current
      if (!resolvedSteps || resolvedSteps.length === 0) {
        throw new Error(
          "Can't run the mutation transaction: at least one step is required."
        )
      }

      const resetToken = resetTokenRef.current
      const controller = createMutationAbortController()
      // Default cancellation handle aborts this submission's controller; for a
      // coalesced duplicate it is replaced with the canonical run's abort.
      cancelRef.current = () => controller.abort()

      // Link a caller-owned signal to this submission's controller.
      if (callOptions?.signal) {
        const externalSignal = callOptions.signal
        if (externalSignal.aborted) {
          controller.abort(externalSignal.reason)
        } else {
          externalSignal.addEventListener(
            'abort',
            () => controller.abort(externalSignal.reason),
            { once: true }
          )
        }
      }

      const mergedOptions: MutationTransactionOptions = {
        ...optionsRef.current,
        ...callOptions,
        // The engine coalesces via dedupKey; the signal always represents this
        // hook submission and is linked to the canonical run on duplication.
        signal: controller.signal
      }

      if (mountedRef.current) {
        setState(prev => ({
          ...prev,
          status: 'running',
          error: undefined,
          lastDuplicated: false
        }))
      }

      const raw: MutationTransactionResult = await runMutationTransaction(
        cache,
        resolvedSteps,
        mergedOptions
      )

      let settled: MutationTransactionSettledResult
      let duplicated = false
      if (raw.status === 'duplicate') {
        duplicated = true
        // Route `cancel()` at the canonical run. The engine has also linked
        // `controller.signal` (aborted via the initial cancel handle) to it.
        cancelRef.current = raw.cancel
        settled = await raw.outcome
      } else {
        settled = raw
      }

      if (mountedRef.current && resetToken === resetTokenRef.current) {
        setState(prev => ({
          status: settled.status,
          result: settled,
          error:
            settled.status === 'failed'
              ? settled.error
              : settled.status === 'cancelled'
                ? settled.reason
                : undefined,
          lastDuplicated: duplicated,
          submissionCount: prev.submissionCount + (duplicated ? 0 : 1)
        }))
      }

      return settled as MutationTransactionSettledResult<Results>
    },
    [cache]
  )

  return {
    execute,
    cancel,
    reset,
    status: state.status,
    isMutating: state.status === 'running',
    result: state.result as
      | MutationTransactionSettledResult<Results>
      | undefined,
    error: state.error,
    lastDuplicated: state.lastDuplicated,
    submissionCount: state.submissionCount
  }
}

export default useMutationTransaction
