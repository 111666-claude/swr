import { serialize } from './serialize'
import { stableHash } from './hash'
import { createCacheHelper } from './helper'
import { SWRGlobalState } from './global-state'
import { getTimestamp } from './timestamp'
import * as revalidateEvents from '../events'
import {
  beginMutationLease,
  registerMutationRun,
  unregisterMutationRun,
  createMutationAbortController,
  type MutationLease,
  type MutationRunRegistration
} from './mutation-coordinator'
export { createMutationAbortController } from './mutation-coordinator'
import { UNDEFINED, isFunction, isUndefined } from './shared'
import type { Cache, Arguments, Key, GlobalState } from '../types'

/**
 * Context passed to a transaction step's remote action.
 */
export interface MutationStepContext {
  /** Zero-based position of the step in the declared order. */
  readonly index: number
  /** Serialized cache key of the step. */
  readonly serializedKey: string
  /** Generation lease guarding the key within this transaction run. */
  readonly generation: number
  /** Abort signal; aborted when the transaction is cancelled. */
  readonly signal: AbortSignal
  /** Reversible snapshot captured before the step's optimistic write. */
  readonly snapshot: Record<string, any> | undefined
}

/**
 * One ordered step of a mutation transaction. Steps are executed strictly in
 * array order; each step owns one cache key and optionally a remote action.
 */
export interface MutationTransactionStep<Result = unknown, Data = any> {
  /** The SWR key of the resource this step updates. */
  key: Key
  /**
   * The remote mutation for this step (e.g. a POST/PATCH). It receives the
   * resolved key and a {@link MutationStepContext}; its resolved value is the
   * step result. Omit it for a cache-only step.
   */
  run?: (
    resolvedKey: Arguments,
    context: MutationStepContext
  ) => Result | Promise<Result>
  /**
   * Optimistic data written before `run` settles. Same semantics as the
   * `optimisticData` option of `mutate`: a value or a callback receiving the
   * committed and currently displayed data.
   */
  optimisticData?: Data | ((committedData?: Data, displayedData?: Data) => Data)
  /**
   * Whether and how to write the settled result into the cache.
   * - `true` (default): write the result directly.
   * - `false`: keep the optimistic value (a later revalidation may refresh it).
   * - function: transform `(result, committedData)` before writing.
   */
  populateCache?:
    | boolean
    | ((result: Result, currentData: Data | undefined) => Data)
  /**
   * Whether to restore the pre-step baseline when the step fails.
   * Defaults to `true`; may be a predicate on the error.
   */
  rollbackOnError?: boolean | ((error: unknown) => boolean)
  /**
   * Revalidate the key after the step commits. Defaults to the transaction
   * level `revalidate` option, which itself defaults to `false` so an explicit
   * transaction stays deterministic.
   */
  revalidate?: boolean | ((data: Result, key: Arguments) => boolean)
  /** Optional stable identifier surfaced in step outcomes. */
  id?: string
}

/**
 * Options for {@link runMutationTransaction}.
 */
export interface MutationTransactionOptions {
  /**
   * Coalescing identity for duplicate submissions. Defaults to a stable hash
   * of the ordered serialized keys. Two concurrent runs with the same
   * `dedupKey` share one execution: the second submission receives a
   * `'duplicate'` outcome and never starts the remote steps again.
   */
  dedupKey?: string
  /**
   * When `false`, duplicate coalescing is disabled and every call runs its own
   * chain. Defaults to `true`.
   */
  dedupe?: boolean
  /** External abort signal; aborting it cancels the transaction. */
  signal?: AbortSignal
  /** Default `revalidate` for steps that do not specify their own. */
  revalidate?: boolean
  /** Called after every step settles (commit, rollback, or skip). */
  onStep?: (outcome: MutationStepOutcome) => void
}

export type MutationStepStatus =
  | 'committed'
  | 'optimistic'
  | 'rolled-back'
  | 'compensated'
  | 'cancelled'
  | 'superseded'
  | 'failed'
  | 'skipped'

/**
 * Per-step outcome in declaration order. The embedded `snapshot` is the
 * reversible pre-step cache entry and can be used for manual recovery when a
 * compensation was fenced off by a newer generation (`status: 'superseded'`).
 */
export interface MutationStepOutcome<Result = unknown> {
  index: number
  id?: string
  /** Serialized cache key. */
  key: string
  /** Original (un-serialized) key argument passed to the step. */
  resolvedKey: Arguments
  status: MutationStepStatus
  /** Resolved remote result, when the action succeeded. */
  result?: Result
  /** Error that stopped or failed the step. */
  error?: unknown
  /** Reversible snapshot captured before the step's first write. */
  snapshot?: Record<string, any> | undefined
  /** Whether a cache write/restore was actually applied under the fence. */
  writeApplied: boolean
}

/** Terminal status of a canonical transaction chain. */
export type MutationTransactionSettledStatus =
  | 'success'
  | 'failed'
  | 'cancelled'

/** Every distinguishable outcome status, including duplicate coalescing. */
export type MutationTransactionStatus =
  | MutationTransactionSettledStatus
  | 'duplicate'

/**
 * Result returned by `runMutationTransaction`. Callers can branch on
 * `status`/`ok` directly. A `'duplicate'` result means the submission was
 * coalesced into an in-flight run; `outcome` resolves to that canonical run's
 * terminal result and `cancel` aborts it.
 */
export type MutationTransactionResult<Results = unknown[]> =
  | MutationTransactionSuccess<Results>
  | MutationTransactionFailed
  | MutationTransactionCancelled
  | MutationTransactionDuplicate<Results>

export interface MutationTransactionBase {
  status: MutationTransactionStatus
  /** `true` exactly for a fully successful chain. */
  ok: boolean
  transactionId: string
  dedupKey: string
  /** Per-step outcomes in declaration order. */
  steps: MutationStepOutcome[]
}

export interface MutationTransactionSuccess<
  Results = unknown[]
> extends MutationTransactionBase {
  status: 'success'
  ok: true
  /** Remote results in declaration order (undefined for cache-only steps). */
  results: Results
}

export interface MutationTransactionFailed extends MutationTransactionBase {
  status: 'failed'
  ok: false
  /** The error that stopped the chain. */
  error: unknown
  /** Index of the step that failed. */
  failedAt: number
  /** Serialized keys restored by automatic compensation. */
  compensatedKeys: string[]
  /** Keys whose compensation was skipped because a newer generation owned them. */
  unrecoveredKeys: string[]
}

export interface MutationTransactionCancelled extends MutationTransactionBase {
  status: 'cancelled'
  ok: false
  /** Abort reason or the cancellation error. */
  reason?: unknown
  compensatedKeys: string[]
  unrecoveredKeys: string[]
}

export interface MutationTransactionDuplicate<
  Results = unknown[]
> extends MutationTransactionBase {
  status: 'duplicate'
  ok: false
  /** Id of the canonical in-flight transaction joined by this submission. */
  existingTransactionId: string
  /** Resolves to the canonical run's terminal outcome. */
  outcome: Promise<MutationTransactionSettledResult<Results>>
  /** Cancels the canonical run. */
  cancel: () => void
}

/** The three terminal outcomes of a canonical run. */
export type MutationTransactionSettledResult<Results = unknown[]> =
  | MutationTransactionSuccess<Results>
  | MutationTransactionFailed
  | MutationTransactionCancelled

/** A transaction mutator already bound to a specific cache provider. */
export type MutateTransaction = (
  steps: MutationTransactionStep<any, any>[],
  options?: MutationTransactionOptions
) => Promise<MutationTransactionResult>

/**
 * Error used internally to mark a transaction stopped by cancellation. It is
 * also surfaced as the cancelled outcome's `reason` when no abort reason was
 * provided.
 */
export class MutationTransactionCancelledError extends Error {
  constructor(message = 'Mutation transaction was cancelled') {
    super(message)
    this.name = 'MutationTransactionCancelledError'
  }
}

interface FailureState {
  index: number
  error: unknown
  cancelled: boolean
}

let transactionSeq = 0

const createTransactionId = () =>
  `mutation-tx-${++transactionSeq}-${getTimestamp()}`

const resolveDedupKey = (
  steps: MutationTransactionStep<any, any>[],
  explicit?: string
): string => {
  if (!isUndefined(explicit)) return explicit
  return stableHash(
    steps.map(step => serialize(step.key)[0] || '').join('\u0000')
  )
}

/**
 * Trigger the first registered revalidator for a key, mirroring the
 * `startRevalidate` behavior of the core mutator: concurrent request markers
 * are removed so the new validation is not deduplicated away.
 */
const triggerKeyRevalidate = (
  cache: Cache,
  serializedKey: string,
  resolvedKey: Arguments,
  revalidate: boolean | ((data: unknown, key: Arguments) => boolean),
  data: unknown
): void => {
  const shouldRevalidate = isFunction(revalidate)
    ? revalidate(data, resolvedKey)
    : revalidate
  if (!shouldRevalidate) return

  const [EVENT_REVALIDATORS, , FETCH, PRELOAD] = SWRGlobalState.get(
    cache
  ) as GlobalState
  delete FETCH[serializedKey]
  delete PRELOAD[serializedKey]
  const revalidators = EVENT_REVALIDATORS[serializedKey]
  if (revalidators && revalidators[0]) {
    void revalidators[0](revalidateEvents.MUTATE_EVENT)
  }
}

/**
 * Executes an ordered list of related-key mutation steps with per-key
 * generations and reversible snapshots.
 *
 * Safety contract:
 * - Every key gets a generation lease and a snapshot before its first write.
 * - A commit or rollback is applied only while the lease is the current
 *   generation, so a rollback can never overwrite data written by a newer
 *   mutation and a stale continuation can never write back after rollback.
 * - Steps run in declaration order. When a step fails or the transaction is
 *   cancelled, the failing step is rolled back and every already-committed
 *   step is compensated in reverse order from its snapshot.
 * - Compensation of a key is skipped (and reported in `unrecoveredKeys`) when
 *   a newer generation has taken that key; the snapshot stays in the outcome
 *   for manual recovery.
 */
export async function executeMutationTransaction(
  cache: Cache,
  steps: MutationTransactionStep<any, any>[],
  options: MutationTransactionOptions = {},
  controller: AbortController,
  transactionId: string,
  dedupKey: string
): Promise<MutationTransactionSettledResult> {
  const signal = controller.signal

  // Link an external abort signal to the run controller.
  if (options.signal && options.signal !== signal) {
    if (options.signal.aborted) {
      controller.abort(options.signal.reason)
    } else {
      options.signal.addEventListener(
        'abort',
        () => controller.abort(options.signal?.reason),
        { once: true }
      )
    }
  }

  // Pre-serialize every key so all outcomes carry their key even when the
  // chain stops early.
  const serialized = steps.map(step => serialize(step.key))
  const records: MutationStepOutcome[] = steps.map((step, index) => ({
    index,
    id: step.id,
    key: serialized[index][0] || '',
    resolvedKey: serialized[index][1],
    status: 'skipped',
    writeApplied: false
  }))

  // One generation lease per unique serialized key within this run.
  const leases = new Map<string, MutationLease>()
  const getLease = (serializedKey: string): MutationLease => {
    let lease = leases.get(serializedKey)
    if (!lease) {
      lease = beginMutationLease(cache, serializedKey)
      leases.set(serializedKey, lease)
    }
    return lease
  }

  const [, MUTATION] = SWRGlobalState.get(cache) as GlobalState
  let failure: FailureState | null = null

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]
    const record = records[index]
    const [serializedKey, resolvedKey] = serialized[index]

    if (!serializedKey) {
      record.status = 'failed'
      record.error = new Error(
        `Mutation transaction step #${index} is missing a valid key.`
      )
      failure = { index, error: record.error, cancelled: false }
      break
    }

    if (signal.aborted) {
      const error =
        signal.reason instanceof Error
          ? signal.reason
          : new MutationTransactionCancelledError()
      record.status = 'cancelled'
      record.error = error
      failure = { index, error, cancelled: true }
      break
    }

    const lease = getLease(serializedKey)
    record.snapshot = lease.snapshot

    // Keep the legacy mutation timestamp markers in sync so the existing
    // fetch race/dedup machinery (and `unload`) recognizes this transaction
    // as a mutation overlapping with revalidations. Keep a reference to the
    // marker array so a stale step never writes its end timestamp onto a
    // newer owner's replacement marker.
    const startedAt = getTimestamp()
    const mutationMarker: [number, number] = [startedAt, 0]
    MUTATION[serializedKey] = mutationMarker

    const [getState] = createCacheHelper<
      Record<string, any>,
      Record<string, any>
    >(cache, serializedKey)
    const currentState = getState()
    const displayedData = currentState.data
    const committedData = isUndefined(currentState._c)
      ? displayedData
      : currentState._c

    // 1) Optimistic cache update (cache-first, before the remote submission).
    let optimisticApplied = false
    let optimisticData = step.optimisticData
    if (!isUndefined(optimisticData)) {
      optimisticData = isFunction(optimisticData)
        ? optimisticData(committedData, displayedData)
        : optimisticData
      const applied = lease.write({
        data: optimisticData,
        _c: committedData
      })
      optimisticApplied = applied
      record.writeApplied = applied
    }

    // 2) Submit the remote action in declaration order.
    let result: unknown
    let stepError: unknown
    try {
      if (isFunction(step.run)) {
        result = await step.run(resolvedKey, {
          index,
          serializedKey,
          generation: lease.generation,
          signal,
          snapshot: lease.snapshot
        })
      }
    } catch (error) {
      stepError = error
    }

    // Mark this step's mutation marker as ended, but only if it is still the
    // current marker for the key (a concurrent run may have replaced it).
    if (MUTATION[serializedKey] === mutationMarker) {
      mutationMarker[1] = getTimestamp()
    }

    // Cancellation that landed while the action was in flight stops the chain
    // even if the action itself settled successfully. A real error thrown by
    // the step is kept as the reason when both happen.
    if (signal.aborted && isUndefined(stepError)) {
      stepError =
        signal.reason instanceof Error
          ? signal.reason
          : new MutationTransactionCancelledError()
    }

    // 3a) Failure / cancellation of this step: roll back its optimistic write
    //     only while this generation still owns the key.
    if (!isUndefined(stepError)) {
      const cancelled =
        signal.aborted || stepError instanceof MutationTransactionCancelledError
      record.error = stepError
      const shouldRollback = isFunction(step.rollbackOnError)
        ? step.rollbackOnError(stepError)
        : step.rollbackOnError !== false

      if (optimisticApplied && shouldRollback) {
        const restored = lease.restore({
          data: committedData,
          _c: UNDEFINED
        })
        record.writeApplied = restored
        record.status = restored ? 'rolled-back' : 'superseded'
      } else {
        record.status = cancelled ? 'cancelled' : 'failed'
      }

      failure = { index, error: stepError, cancelled }
      options.onStep?.(record)
      break
    }

    // 3b) Success: commit the result under the generation fence.
    record.result = result
    const populateCache = step.populateCache ?? true
    if (populateCache) {
      let applied = false
      if (isFunction(populateCache)) {
        applied = lease.write({
          data: populateCache(result, committedData),
          error: UNDEFINED,
          _c: UNDEFINED
        })
      } else {
        applied = lease.write({
          data: result,
          error: UNDEFINED,
          _c: UNDEFINED
        })
      }
      record.writeApplied = applied
      record.status = applied ? 'committed' : 'superseded'
    } else {
      // Keep the optimistic value and clear the committed-data backup so the
      // displayed value becomes the baseline for future mutations.
      lease.write({ _c: UNDEFINED })
      record.status = optimisticApplied ? 'optimistic' : 'committed'
    }

    const revalidate = step.revalidate ?? options.revalidate ?? false
    if (revalidate) {
      triggerKeyRevalidate(
        cache,
        serializedKey,
        resolvedKey,
        revalidate,
        result
      )
    }

    options.onStep?.(record)
  }

  // 4) Partial-failure / cancellation recovery: compensate every earlier step
  //    that actually applied a cache change, in reverse declaration order.
  //    Each restore is generation-fenced, so a key taken over by a newer
  //    mutation is never rolled back over the new data.
  const compensatedKeys: string[] = []
  const unrecoveredKeys: string[] = []
  if (failure) {
    for (let index = failure.index - 1; index >= 0; index--) {
      const record = records[index]
      if (record.status !== 'committed' && record.status !== 'optimistic') {
        continue
      }
      const lease = leases.get(record.key)
      if (!lease) continue
      const restored = lease.restore()
      if (restored) {
        record.status = 'compensated'
        record.writeApplied = true
        compensatedKeys.push(record.key)
      } else {
        record.status = 'superseded'
        unrecoveredKeys.push(record.key)
      }
    }
  }

  if (failure) {
    if (failure.cancelled) {
      return {
        status: 'cancelled',
        ok: false,
        transactionId,
        dedupKey,
        reason: failure.error,
        steps: records,
        compensatedKeys,
        unrecoveredKeys
      }
    }
    return {
      status: 'failed',
      ok: false,
      transactionId,
      dedupKey,
      error: failure.error,
      failedAt: failure.index,
      steps: records,
      compensatedKeys,
      unrecoveredKeys
    }
  }

  return {
    status: 'success',
    ok: true,
    transactionId,
    dedupKey,
    steps: records,
    results: records.map(record => record.result)
  }
}

/**
 * Runs an ordered, transactional mutation over related keys on the given cache.
 *
 * Concurrent submissions with the same resolved `dedupKey` are coalesced: the
 * first call owns the chain and subsequent calls receive a `'duplicate'`
 * result whose `outcome` resolves to the canonical terminal result. The remote
 * steps therefore execute at most once per in-flight identity, even when the
 * trigger is fired repeatedly.
 */
export function runMutationTransaction(
  cache: Cache,
  steps: MutationTransactionStep<any, any>[],
  options: MutationTransactionOptions = {}
): Promise<MutationTransactionResult> {
  const dedupKey = resolveDedupKey(steps, options.dedupKey)

  // Coalescing disabled: run a standalone chain.
  if (options.dedupe === false) {
    const controller = createMutationAbortController()
    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason)
      else
        options.signal.addEventListener(
          'abort',
          () => controller.abort(options.signal?.reason),
          { once: true }
        )
    }
    return executeMutationTransaction(
      cache,
      steps,
      options,
      controller,
      createTransactionId(),
      dedupKey
    )
  }

  // The canonical run owns a controller and a deferred terminal promise that is
  // registered synchronously (before any await) so same-tick duplicates join.
  const controller = createMutationAbortController()
  let resolveRun!: (result: MutationTransactionSettledResult) => void
  const runPromise = new Promise<MutationTransactionSettledResult>(resolve => {
    resolveRun = resolve
  })

  const registration: MutationRunRegistration<MutationTransactionSettledResult> =
    {
      id: createTransactionId(),
      dedupKey,
      promise: runPromise,
      abort: () => controller.abort()
    }

  const { existing } = registerMutationRun(cache, dedupKey, registration)
  if (existing) {
    // Link the duplicate caller's own signal to the canonical run so the
    // hook's cancel handle (or the caller's AbortController) can stop it.
    if (options.signal) {
      if (options.signal.aborted) existing.abort()
      else
        options.signal.addEventListener('abort', () => existing.abort(), {
          once: true
        })
    }
    return Promise.resolve<MutationTransactionResult>({
      status: 'duplicate',
      ok: false,
      transactionId: registration.id,
      dedupKey,
      steps: [],
      existingTransactionId: existing.id,
      outcome: existing.promise,
      cancel: existing.abort
    })
  }

  const transactionId = registration.id
  void executeMutationTransaction(
    cache,
    steps,
    options,
    controller,
    transactionId,
    dedupKey
  ).then(
    result => {
      unregisterMutationRun(cache, dedupKey, registration)
      resolveRun(result)
    },
    error => {
      // The executor is expected to capture every failure; this is a defensive
      // fallback so the registered promise never hangs.
      unregisterMutationRun(cache, dedupKey, registration)
      resolveRun({
        status: 'failed',
        ok: false,
        transactionId,
        dedupKey,
        error,
        failedAt: -1,
        steps: [],
        compensatedKeys: [],
        unrecoveredKeys: []
      })
    }
  )

  return runPromise
}
