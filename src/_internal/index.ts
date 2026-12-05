import SWRConfig from './utils/config-context'
import * as revalidateEvents from './events'
import { INFINITE_PREFIX } from './constants'

export { SWRConfig, revalidateEvents, INFINITE_PREFIX }

export { initCache } from './utils/cache'
export {
  defaultConfig,
  cache,
  mutate,
  mutateTransaction,
  unload,
  revalidateTag,
  compare
} from './utils/config'
import { setupDevTools } from './utils/devtools'
export * from './utils/env'
export { SWRGlobalState } from './utils/global-state'
export { stableHash } from './utils/hash'
export * from './utils/helper'
export * from './utils/shared'
export { mergeConfigs } from './utils/merge-config'
export { internalMutate } from './utils/mutate'
export {
  runMutationTransaction,
  executeMutationTransaction,
  MutationTransactionCancelledError
} from './utils/mutation-transaction'
export type {
  MutateTransaction,
  MutationTransactionStep,
  MutationStepContext,
  MutationTransactionOptions,
  MutationStepStatus,
  MutationStepOutcome,
  MutationTransactionStatus,
  MutationTransactionSettledStatus,
  MutationTransactionResult,
  MutationTransactionSettledResult,
  MutationTransactionBase,
  MutationTransactionSuccess,
  MutationTransactionFailed,
  MutationTransactionCancelled,
  MutationTransactionDuplicate
} from './utils/mutation-transaction'
export {
  beginMutationLease,
  getMutationGeneration,
  registerMutationRun,
  unregisterMutationRun,
  invalidateMutationCoordinator,
  createMutationAbortController
} from './utils/mutation-coordinator'
export type {
  MutationLease,
  MutationSnapshot,
  MutationRunRegistration
} from './utils/mutation-coordinator'
export { normalize } from './utils/normalize-args'
export { withArgs } from './utils/resolve-args'
export { serialize } from './utils/serialize'
export { subscribeCallback } from './utils/subscribe-key'
export { getTimestamp } from './utils/timestamp'
export { useSWRConfig } from './utils/use-swr-config'
export { preset, defaultConfigOptions } from './utils/web-preset'
export { withMiddleware } from './utils/with-middleware'
export { preload } from './utils/preload'

export * from './types'

setupDevTools()
