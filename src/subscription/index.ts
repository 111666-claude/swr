import type {
  Key,
  SWRHook,
  Middleware,
  SWRConfiguration,
  SWRConfig
} from '../index'
import type {
  SWRSubscriptionOptions,
  SWRSubscription,
  SWRSubscriptionResponse,
  SWRSubscriptionHook
} from './types'
import useSWR from '../index'
import {
  withMiddleware,
  serialize,
  useIsomorphicLayoutEffect,
  createCacheHelper
} from '../_internal'
import {
  SUBSCRIPTION_PREFIX,
  SUBSCRIPTION_STATE_VERSION,
  SUBSCRIPTION_STATE_VERSION_FIELD,
  getSubscriptionReadMode,
  getSubscriptionVersionError
} from './state'

// [subscription count, disposer, last consumed event]
type SubscriptionStates = [
  Map<string, number>,
  Map<string, () => void>,
  Map<string, { error: any; data: any }>
]
const subscriptionStorage = new WeakMap<object, SubscriptionStates>()

export const subscription = (<Data = any, Error = any>(useSWRNext: SWRHook) =>
  (
    _key: Key,
    subscribe: SWRSubscription<any, Data, Error>,
    config: SWRConfiguration & typeof SWRConfig.defaultValue
  ): SWRSubscriptionResponse<Data, Error> => {
    const [key, args] = serialize(_key)

    // Prefix the key to avoid conflicts with other SWR resources.
    const subscriptionKey = key ? SUBSCRIPTION_PREFIX + key : undefined
    const swr = useSWRNext(subscriptionKey, null, config)

    const { cache } = config

    // Ensure that the subscription state is scoped by the cache boundary, so
    // you can have multiple SWR zones with subscriptions having the same key.
    if (!subscriptionStorage.has(cache)) {
      subscriptionStorage.set(cache, [
        new Map<string, number>(),
        new Map<string, () => void>(),
        new Map<string, { error: any; data: any }>()
      ])
    }

    const [subscriptions, disposers, consumedEvents] =
      subscriptionStorage.get(cache)!

    useIsomorphicLayoutEffect(() => {
      if (!subscriptionKey) return

      const [, set] = createCacheHelper<Data>(cache, subscriptionKey)
      const refCount = subscriptions.get(subscriptionKey) || 0

      const next: SWRSubscriptionOptions<Data, Error>['next'] = (
        error,
        data
      ) => {
        // Devtools replay can deliver the exact same event more than once.
        // Consume every event only once: an event identical to the last
        // consumed one (same error and same data) is a replay and skipped.
        const last = consumedEvents.get(subscriptionKey)
        if (
          last &&
          Object.is(last.error, error) &&
          Object.is(last.data, data)
        ) {
          return
        }
        consumedEvents.set(subscriptionKey, { error, data })

        if (error !== null && typeof error !== 'undefined') {
          set({ error })
        } else {
          set({ error: undefined })
          swr.mutate(data, false)
        }
      }

      // Increment the ref count.
      subscriptions.set(subscriptionKey, refCount + 1)

      if (!refCount) {
        // Once the migration is committed, new writes carry the version
        // marker. The payload fields stay top-level, so old clients keep
        // reading these entries during the migration window.
        if (getSubscriptionReadMode(cache) === 'v2') {
          set({
            [SUBSCRIPTION_STATE_VERSION_FIELD]: SUBSCRIPTION_STATE_VERSION
          } as any)
        }

        const dispose = subscribe(args, { next })
        if (typeof dispose !== 'function') {
          throw new Error(
            'The `subscribe` function must return a function to unsubscribe.'
          )
        }
        disposers.set(subscriptionKey, dispose)
      }

      return () => {
        const count = subscriptions.get(subscriptionKey)! - 1

        subscriptions.set(subscriptionKey, count)

        // Dispose if it's the last one.
        if (!count) {
          const dispose = disposers.get(subscriptionKey)
          dispose?.()

          // Remove both entries, so the internal states only retain the
          // subscription keys that currently have active subscribers.
          subscriptions.delete(subscriptionKey)
          disposers.delete(subscriptionKey)
          consumedEvents.delete(subscriptionKey)
        }
      }
    }, [subscriptionKey])

    return {
      get data() {
        // Explicit degradation: an entry with an unknown version surfaces
        // as a version error instead of being served as empty data.
        if (
          subscriptionKey &&
          getSubscriptionVersionError(cache, subscriptionKey)
        ) {
          return undefined
        }
        return swr.data
      },
      get error() {
        const versionError =
          subscriptionKey && getSubscriptionVersionError(cache, subscriptionKey)
        if (versionError) return versionError
        return swr.error
      }
    }
  }) as unknown as Middleware

/**
 * A hook to subscribe a SWR resource to an external data source for continuous updates.
 * @experimental This API is experimental and might change in the future.
 * @example
 * ```jsx
 * import useSWRSubscription from 'swr/subscription'
 *
 * const { data, error } = useSWRSubscription(key, (key, { next }) => {
 *   const unsubscribe = dataSource.subscribe(key, (err, data) => {
 *     next(err, data)
 *   })
 *   return unsubscribe
 * })
 * ```
 */
const useSWRSubscription = withMiddleware(
  useSWR,
  subscription
) as SWRSubscriptionHook

export default useSWRSubscription

export type {
  SWRSubscription,
  SWRSubscriptionOptions,
  SWRSubscriptionResponse,
  SWRSubscriptionHook
}

export {
  SUBSCRIPTION_PREFIX,
  SUBSCRIPTION_STATE_VERSION,
  LEGACY_SUBSCRIPTION_STATE_VERSION,
  SUBSCRIPTION_STATE_VERSION_FIELD,
  SUBSCRIPTION_VERSION_ERROR_CODE,
  SubscriptionVersionError,
  detectSubscriptionStateVersion,
  migrateSubscriptionEntry,
  inspectSubscriptionCache,
  commitSubscriptionMigration,
  rollbackSubscriptionMigration,
  getSubscriptionReadMode
} from './state'

export type {
  SubscriptionReadMode,
  SubscriptionMigrationEntryStatus,
  SubscriptionMigrationEntryResult,
  SubscriptionMigrationReport
} from './types'
