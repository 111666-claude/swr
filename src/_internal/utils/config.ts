import type {
  PublicConfiguration,
  FullConfiguration,
  RevalidatorOptions,
  Revalidator,
  ScopedMutator,
  Cache,
  Unloader,
  TagRevalidator
} from '../types'

import { initCache } from './cache'
import { preset } from './web-preset'
import { slowConnection } from './env'
import { isUndefined, noop, mergeObjects } from './shared'
import { runMutationTransaction } from './mutation-transaction'
import type { MutateTransaction } from './mutation-transaction'

import { dequal } from 'dequal/lite'

// error retry
const onErrorRetry = (
  _: unknown,
  __: string,
  config: Readonly<PublicConfiguration>,
  revalidate: Revalidator,
  opts: Required<RevalidatorOptions>
): void => {
  const maxRetryCount = config.errorRetryCount
  const currentRetryCount = opts.retryCount

  // Exponential backoff
  const timeout =
    ~~(
      (Math.random() + 0.5) *
      (1 << (currentRetryCount < 8 ? currentRetryCount : 8))
    ) * config.errorRetryInterval

  if (!isUndefined(maxRetryCount) && currentRetryCount > maxRetryCount) {
    return
  }

  setTimeout(revalidate, timeout, opts)
}

const compare = dequal

// Default cache provider
const [cache, mutate, , , unload, revalidateTag] = initCache(new Map()) as [
  Cache<any>,
  ScopedMutator,
  unknown,
  unknown,
  Unloader,
  TagRevalidator
]
export { cache, mutate, unload, revalidateTag, compare }

/**
 * Transactional multi-key mutation bound to the default global cache.
 * For a cache provided via `SWRConfig`, use `useMutationTransaction` or call
 * `runMutationTransaction(config.cache, steps, options)` directly.
 */
export const mutateTransaction: MutateTransaction = (steps, options) =>
  runMutationTransaction(cache, steps, options)

// Default config
export const defaultConfig: FullConfiguration = mergeObjects(
  {
    // events
    onLoadingSlow: noop,
    onSuccess: noop,
    onError: noop,
    onErrorRetry,
    onDiscarded: noop,

    // switches
    revalidateOnFocus: true,
    revalidateOnReconnect: true,
    revalidateIfStale: true,
    shouldRetryOnError: true,

    // timeouts
    errorRetryInterval: slowConnection ? 10000 : 5000,
    focusThrottleInterval: 5 * 1000,
    dedupingInterval: 2 * 1000,
    loadingTimeout: slowConnection ? 5000 : 3000,

    // providers
    compare,
    isPaused: () => false,
    cache,
    mutate,
    unload,
    revalidateTag,
    fallback: {}
  },
  // use web preset by default
  preset
)
