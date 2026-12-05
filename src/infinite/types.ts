import type {
  SWRConfiguration,
  SWRResponse,
  Arguments,
  BareFetcher,
  State,
  StrictTupleKey,
  MutatorOptions,
  MutatorCallback
} from '../_internal'

type FetcherResponse<Data = unknown> = Data | Promise<Data>

export type SWRInfiniteFetcher<
  Data = any,
  KeyLoader extends SWRInfiniteKeyLoader = SWRInfiniteKeyLoader
> = KeyLoader extends (...args: any[]) => any
  ? ReturnType<KeyLoader> extends (infer T) | null | false | undefined
    ? (args: T) => FetcherResponse<Data>
    : never
  : never

export type SWRInfiniteKeyLoader<
  Data = any,
  Args extends Arguments = Arguments
> = (index: number, previousPageData: Data | null) => Args

export interface SWRInfiniteCompareFn<Data = any> {
  (a: Data | undefined, b: Data | undefined): boolean
  (a: Data[] | undefined, b: Data[] | undefined): boolean
}
export interface SWRInfiniteConfiguration<
  Data = any,
  Error = any,
  Fn extends SWRInfiniteFetcher<Data> = BareFetcher<Data>
> extends Omit<SWRConfiguration<Data[], Error>, 'compare'> {
  initialSize?: number
  revalidateAll?: boolean
  persistSize?: boolean
  revalidateFirstPage?: boolean
  parallel?: boolean
  fetcher?: Fn
  compare?: SWRInfiniteCompareFn<Data>
}

interface SWRInfiniteRevalidateFn<Data = any> {
  (data: Data, key: Arguments): boolean
}

export type SWRInfiniteKeyedMutator<Data> = <MutationData = Data>(
  data?: Data | Promise<Data | undefined> | MutatorCallback<Data>,
  opts?: boolean | SWRInfiniteMutatorOptions<Data, MutationData>
) => Promise<Data | MutationData | undefined>

export interface SWRInfiniteMutatorOptions<
  Data = any,
  MutationData = Data
> extends Omit<MutatorOptions<Data, MutationData>, 'revalidate'> {
  revalidate?:
    | boolean
    | SWRInfiniteRevalidateFn<Data extends unknown[] ? Data[number] : never>
}

export interface SWRInfiniteResponse<Data = any, Error = any> extends Omit<
  SWRResponse<Data[], Error>,
  'mutate'
> {
  size: number
  setSize: (
    size: number | ((_size: number) => number)
  ) => Promise<Data[] | undefined>
  /**
   * Cancel the page-fetch run currently in flight. Only pages that have not
   * been committed are affected: already loaded pages and the committed page
   * size stay untouched, while a pending `setSize` extension rolls back.
   * Resolves once every uncommitted request has been settled or aborted.
   */
  cancel: () => Promise<SWRInfiniteSetSizeResult<Data>>
  mutate: SWRInfiniteKeyedMutator<Data[]>
}

export interface SWRInfiniteHook {
  <
    Data = any,
    Error = any,
    KeyLoader extends SWRInfiniteKeyLoader = (
      index: number,
      previousPageData: Data | null
    ) => StrictTupleKey
  >(
    getKey: KeyLoader
  ): SWRInfiniteResponse<Data, Error>
  <
    Data = any,
    Error = any,
    KeyLoader extends SWRInfiniteKeyLoader = (
      index: number,
      previousPageData: Data | null
    ) => StrictTupleKey
  >(
    getKey: KeyLoader,
    fetcher: SWRInfiniteFetcher<Data, KeyLoader> | null
  ): SWRInfiniteResponse<Data, Error>
  <
    Data = any,
    Error = any,
    KeyLoader extends SWRInfiniteKeyLoader = (
      index: number,
      previousPageData: Data | null
    ) => StrictTupleKey
  >(
    getKey: KeyLoader,
    config:
      | SWRInfiniteConfiguration<
          Data,
          Error,
          SWRInfiniteFetcher<Data, KeyLoader>
        >
      | undefined
  ): SWRInfiniteResponse<Data, Error>
  <
    Data = any,
    Error = any,
    KeyLoader extends SWRInfiniteKeyLoader = (
      index: number,
      previousPageData: Data | null
    ) => StrictTupleKey
  >(
    getKey: KeyLoader,
    fetcher: SWRInfiniteFetcher<Data, KeyLoader> | null,
    config:
      | SWRInfiniteConfiguration<
          Data,
          Error,
          SWRInfiniteFetcher<Data, KeyLoader>
        >
      | undefined
  ): SWRInfiniteResponse<Data, Error>
  <Data = any, Error = any>(
    getKey: SWRInfiniteKeyLoader
  ): SWRInfiniteResponse<Data, Error>
  <Data = any, Error = any>(
    getKey: SWRInfiniteKeyLoader,
    fetcher: BareFetcher<Data> | null
  ): SWRInfiniteResponse<Data, Error>
  <Data = any, Error = any>(
    getKey: SWRInfiniteKeyLoader,
    config: SWRInfiniteConfiguration<Data, Error, BareFetcher<Data>> | undefined
  ): SWRInfiniteResponse<Data, Error>
  <Data = any, Error = any>(
    getKey: SWRInfiniteKeyLoader,
    fetcher: BareFetcher<Data> | null,
    config: SWRInfiniteConfiguration<Data, Error, BareFetcher<Data>> | undefined
  ): SWRInfiniteResponse<Data, Error>
}

export interface SWRInfiniteCacheValue<Data = any, Error = any> extends State<
  Data,
  Error
> {
  // We use cache to pass extra info (context) to fetcher so it can be globally
  // shared. The key of the context data is based on the first-page key.
  _i?: boolean
  // Page size is also cached to share the page data between hooks with the
  // same key.
  _l?: number
  // The page size a committed page-fetch run is heading towards. While a
  // `setSize`-triggered run is in flight the hook renders this size, but it is
  // rolled back to `_l` when the run fails or is cancelled, so a failed
  // extension can never overwrite already loaded pages.
  _p?: number
  // Monotonic generation of the page-fetch runs bound to this infinite key.
  // Every run captures it on start; pages committed by a stale generation are
  // discarded, which keeps responses from superseded runs (retries, key
  // changes, cancellations) from writing back into the list.
  _g?: number
  _k?: Arguments
  _r?: boolean | SWRInfiniteRevalidateFn
}

/**
 * Outcome of a single page fetch bound to a page key.
 *
 * The registry keeps at most one in-flight request per page key, so concurrent
 * runs that resolve to the same cursor share the same `InfinitePageRequest`
 * instead of issuing duplicate fetches. Each request is committed at most
 * once, and every consumer observes the same settled result.
 *
 * @internal
 */
export interface InfinitePageRequest<Data = any> {
  /** Serialized page key the request is bound to. */
  key: string
  /** Cursor (un-serialized page argument) the request was started with. */
  cursor: Arguments
  /** Generation of the run that first registered the request. */
  generation: number
  /** Shared fetch promise; never rejects — failures are stored on `error`. */
  promise: Promise<Data>
  /** Page data once the request settled successfully. */
  data?: Data
  /** Error once the request settled with a rejection. */
  error?: unknown
  /** Whether the request has settled (successfully or not). */
  settled: boolean
  /** Optional signal used to abort the underlying fetch on cancellation. */
  abort?: () => void
  /** Runs (identified by their generation) currently awaiting this request. */
  consumers: Set<number>
}

/**
 * Result of a `setSize` operation, allowing callers to tell a committed run
 * apart from a cancelled one or a duplicate submission without knowing the
 * internal fetch steps.
 *
 * @public
 */
export interface SWRInfiniteSetSizeResult<Data = any> {
  /** Whether every requested page was fetched and committed in order. */
  success: boolean
  /** `true` when the run was cancelled before all pages committed. */
  cancelled: boolean
  /** `true` when an identical run was already in flight; no new fetch started. */
  duplicated: boolean
  /** The page list after the operation (the previously committed list on failure). */
  data: Data[] | undefined
  /** The committed page size after the operation. */
  size: number
}
