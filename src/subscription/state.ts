import type { Cache, State } from '../_internal'
import { isUndefined } from '../_internal'

import type {
  SubscriptionMigrationEntryResult,
  SubscriptionMigrationReport,
  SubscriptionReadMode
} from './types'

/**
 * Prefix of the internal cache keys used by `useSWRSubscription`.
 */
export const SUBSCRIPTION_PREFIX = '$sub$'

/**
 * The legacy (v1) subscription cache shape: a bare state object with
 * top-level `data` / `error` fields and no version marker.
 */
export const LEGACY_SUBSCRIPTION_STATE_VERSION = 1

/**
 * The current (v2) subscription cache shape: the same top-level
 * `data` / `error` fields as v1, plus a `__v: 2` version marker.
 *
 * Because the payload fields stay at the top level, old clients keep
 * reading v2 entries transparently, and new clients keep reading v1
 * entries — old and new clients can coexist during the migration
 * window, and rolling back to the legacy read path never loses data.
 */
export const SUBSCRIPTION_STATE_VERSION = 2

/**
 * Field that carries the version marker inside a subscription cache entry.
 */
export const SUBSCRIPTION_STATE_VERSION_FIELD = '__v'

export const SUBSCRIPTION_VERSION_ERROR_CODE =
  'ERR_SWR_SUBSCRIPTION_STATE_VERSION'

const SUPPORTED_VERSIONS = [
  LEGACY_SUBSCRIPTION_STATE_VERSION,
  SUBSCRIPTION_STATE_VERSION
]

/**
 * Error returned (never thrown across the hook boundary) when a
 * subscription cache entry carries a shape this client cannot safely
 * convert. Surfacing it explicitly prevents unmigratable entries from
 * being silently served as empty data.
 */
export class SubscriptionVersionError extends Error {
  /** Stable machine-readable code for programmatic handling. */
  code = SUBSCRIPTION_VERSION_ERROR_CODE
  /** The full cache key (including the `$sub$` prefix) of the entry. */
  key: string
  /** The version marker found on the entry (`undefined` for non-objects). */
  foundVersion: unknown
  /** The versions this client can read and convert. */
  supportedVersions: number[]

  constructor(key: string, foundVersion: unknown) {
    super(
      `Cannot read the subscription cache entry "${key}": ` +
        `found version ${JSON.stringify(foundVersion)}, ` +
        `supported versions are ${SUPPORTED_VERSIONS.join(', ')}.`
    )
    this.name = 'SubscriptionVersionError'
    this.key = key
    this.foundVersion = foundVersion
    this.supportedVersions = [...SUPPORTED_VERSIONS]
    // Keep `instanceof` working when transpiled down to ES5.
    Object.setPrototypeOf(this, SubscriptionVersionError.prototype)
  }
}

/**
 * Detect the version of a raw subscription cache entry.
 * Returns `null` when the shape is unknown and cannot be converted safely.
 */
export const detectSubscriptionStateVersion = (
  entry: unknown
): number | null => {
  if (entry === null || typeof entry !== 'object') return null
  const version = (entry as Record<string, unknown>)[
    SUBSCRIPTION_STATE_VERSION_FIELD
  ]
  if (isUndefined(version)) return LEGACY_SUBSCRIPTION_STATE_VERSION
  if (version === SUBSCRIPTION_STATE_VERSION) return SUBSCRIPTION_STATE_VERSION
  return null
}

// The default read path is a runtime flag scoped by the cache boundary, so
// switching it (and rolling it back) never requires a restart and never
// touches the stored entries.
const subscriptionReadModes = new WeakMap<object, SubscriptionReadMode>()

/**
 * The read path currently used for subscription entries of this cache.
 * Defaults to `'legacy'` until `commitSubscriptionMigration` switches it.
 */
export const getSubscriptionReadMode = (cache: Cache): SubscriptionReadMode =>
  subscriptionReadModes.get(cache) || 'legacy'

/**
 * Pure, read-only migration of a single subscription cache entry.
 * Never touches the cache — the converted value is returned as `value`
 * so callers can inspect it before deciding to commit.
 */
export const migrateSubscriptionEntry = (
  key: string,
  entry: unknown
): SubscriptionMigrationEntryResult => {
  const version = detectSubscriptionStateVersion(entry)
  const base = {
    key,
    fromVersion: version,
    toVersion: SUBSCRIPTION_STATE_VERSION
  }

  if (version === SUBSCRIPTION_STATE_VERSION) {
    return { ...base, status: 'current' }
  }
  if (version === LEGACY_SUBSCRIPTION_STATE_VERSION) {
    // v1 → v2 only adds the version marker; the payload is preserved as-is.
    return {
      ...base,
      status: 'outdated',
      value: {
        ...(entry as Record<string, unknown>),
        [SUBSCRIPTION_STATE_VERSION_FIELD]: SUBSCRIPTION_STATE_VERSION
      }
    }
  }
  return {
    ...base,
    status: 'unmigratable',
    error: new SubscriptionVersionError(
      key,
      entry === null || typeof entry !== 'object'
        ? entry
        : (entry as Record<string, unknown>)[SUBSCRIPTION_STATE_VERSION_FIELD]
    )
  }
}

const collectSubscriptionEntries = (cache: Cache) => {
  const entries: SubscriptionMigrationEntryResult[] = []
  for (const key of cache.keys()) {
    if (key.startsWith(SUBSCRIPTION_PREFIX)) {
      entries.push(migrateSubscriptionEntry(key, cache.get(key)))
    }
  }
  return entries
}

/**
 * Read-only, per-key migration report for every subscription entry in the
 * cache. Does not write anything and does not switch the read path — use it
 * to preview exactly what a commit would do, key by key. Entries that cannot
 * be converted are reported with an explicit `SubscriptionVersionError`.
 */
export const inspectSubscriptionCache = (
  cache: Cache
): SubscriptionMigrationReport => ({
  entries: collectSubscriptionEntries(cache),
  committed: false,
  mode: getSubscriptionReadMode(cache)
})

/**
 * Validate every subscription entry and, only if all of them are
 * convertible, write the migrated values and switch the default read path
 * to the current version. If any key fails validation, nothing is written
 * and the read path stays on `'legacy'` — the commit is all-or-nothing.
 */
export const commitSubscriptionMigration = (
  cache: Cache
): SubscriptionMigrationReport => {
  const entries = collectSubscriptionEntries(cache)

  // Full validation happens before any write.
  if (entries.some(entry => entry.status === 'unmigratable')) {
    return { entries, committed: false, mode: getSubscriptionReadMode(cache) }
  }

  const committedEntries = entries.map(entry => {
    if (entry.status === 'outdated') {
      cache.set(entry.key, entry.value as State)
      return { ...entry, status: 'migrated' as const, value: undefined }
    }
    return entry
  })

  subscriptionReadModes.set(cache, 'v2')
  return { entries: committedEntries, committed: true, mode: 'v2' }
}

/**
 * Roll the default read path back to the legacy behavior at runtime, without
 * a restart. Migrated entries keep their top-level `data` / `error` fields,
 * so the legacy path — and any old client — keeps working after a rollback.
 */
export const rollbackSubscriptionMigration = (cache: Cache): void => {
  subscriptionReadModes.set(cache, 'legacy')
}

/**
 * Explicit degradation for the hook read path: returns a
 * `SubscriptionVersionError` when the entry under `key` has an unknown
 * version, so it surfaces as an error instead of empty data. The entry
 * itself is left untouched for a client that understands it.
 */
export const getSubscriptionVersionError = (
  cache: Cache,
  key: string
): SubscriptionVersionError | undefined => {
  const entry = cache.get(key)
  if (isUndefined(entry)) return
  if (detectSubscriptionStateVersion(entry) === null) {
    return migrateSubscriptionEntry(key, entry).error
  }
}
