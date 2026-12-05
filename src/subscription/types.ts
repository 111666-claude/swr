import type { Key, SWRConfiguration, MutatorCallback } from '../index'
import type { SubscriptionVersionError } from './state'

export type SWRSubscriptionOptions<Data = any, Error = any> = {
  next: (err?: Error | null, data?: Data | MutatorCallback<Data>) => void
}

export type SWRSubscription<
  SWRSubKey extends Key = Key,
  Data = any,
  Error = any
> = SWRSubKey extends () => (infer Arg) | null | undefined | false
  ? (key: Arg, { next }: SWRSubscriptionOptions<Data, Error>) => void
  : SWRSubKey extends null | undefined | false
    ? never
    : SWRSubKey extends infer Arg
      ? (key: Arg, { next }: SWRSubscriptionOptions<Data, Error>) => void
      : never

export type SWRSubscriptionResponse<Data = any, Error = any> = {
  data?: Data
  error?: Error
}

export type SWRSubscriptionHook = <
  Data = any,
  Error = any,
  SWRSubKey extends Key = Key
>(
  key: SWRSubKey,
  subscribe: SWRSubscription<SWRSubKey, Data, Error>,
  config?: SWRConfiguration
) => SWRSubscriptionResponse<Data, Error>

/**
 * Which cache shape the subscription read path expects by default.
 * `'legacy'` reads v1 entries only; `'v2'` reads both and stamps new
 * writes with the current version marker.
 */
export type SubscriptionReadMode = 'legacy' | 'v2'

export type SubscriptionMigrationEntryStatus =
  | 'current'
  | 'outdated'
  | 'migrated'
  | 'unmigratable'

/**
 * Read-only migration result for a single subscription cache key.
 * `value` holds the would-be written entry for `outdated` keys, so the
 * full conversion can be reviewed before anything is committed.
 */
export type SubscriptionMigrationEntryResult = {
  key: string
  fromVersion: number | null
  toVersion: number
  status: SubscriptionMigrationEntryStatus
  value?: unknown
  error?: SubscriptionVersionError
}

export type SubscriptionMigrationReport = {
  entries: SubscriptionMigrationEntryResult[]
  committed: boolean
  mode: SubscriptionReadMode
}
