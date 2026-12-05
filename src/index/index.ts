// useSWR
import useSWR from './use-swr'
export default useSWR
// Core APIs
export { SWRConfig } from './use-swr'
export { unstable_serialize } from './serialize'
export { useSWRConfig } from '../_internal'
export { mutate } from '../_internal'
export {
  mutateTransaction,
  runMutationTransaction,
  MutationTransactionCancelledError
} from '../_internal'
// Aliases for the same transactional multi-key mutation capability.
export { mutateTransaction as transactionMutate } from '../_internal'
export { mutateTransaction as mutateKeys } from '../_internal'
export { unload } from '../_internal'
export { revalidateTag } from '../_internal'
export { preload } from '../_internal'

// Config

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface SWRGlobalConfig {
  // suspense: true
}

// Types
export type {
  SWRConfiguration,
  SWRConfigValue,
  Revalidator,
  RevalidatorOptions,
  Key,
  KeyLoader,
  KeyedMutator,
  SWRHook,
  SWRResponse,
  Cache,
  BareFetcher,
  Fetcher,
  MutatorCallback,
  MutatorOptions,
  Middleware,
  Arguments,
  State,
  ScopedMutator,
  Unloader,
  UnloadOptions,
  TagRevalidator,
  CacheData,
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
  MutationTransactionDuplicate,
  MutationLease,
  MutationSnapshot
} from '../_internal'
