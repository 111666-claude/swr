import { useEffect } from 'react'
import useSWRInfinite, {
  unstable_serialize,
  type SWRInfiniteResponse,
  type SWRInfiniteSetSizeResult,
  type SWRInfiniteKeyLoader
} from 'swr/infinite'

// A single page is `string[]`; the hook aggregates pages into `string[][]`.
type Page = string[]

// Existing key-loader / fetcher signatures remain valid (backward
// compatibility: old call sites must keep compiling).
const getKey: SWRInfiniteKeyLoader = (index, previousPageData) => {
  if (index === 0) return '/list'
  if (!previousPageData || !(previousPageData as Page).length) return null
  return `/list?cursor=${index}`
}

function Comp() {
  const {
    data,
    error,
    size,
    isValidating,
    isLoading,
    setSize,
    cancel,
    mutate
  } = useSWRInfinite<Page, Error>(
    getKey,
    key => fetch(key!).then(r => r.json())
  )

  // Legacy setSize shape: a promise of the aggregated page list (or undefined).
  const legacy: Promise<Page[] | undefined> = setSize(2)
  void legacy
  const callbackSize: Promise<Page[] | undefined> = setSize(s => s + 1)
  void callbackSize

  // New cancel capability: a distinguishable, recoverable result.
  const cancelled: Promise<SWRInfiniteSetSizeResult<Page>> = cancel()
  cancelled.then(result => {
    const success: boolean = result.success
    const wasCancelled: boolean = result.cancelled
    const duplicated: boolean = result.duplicated
    const pages: Page[] | undefined = result.data
    const committedSize: number = result.size
    void [success, wasCancelled, duplicated, pages, committedSize]
  })

  // Bound mutate keeps its existing signature over the aggregated list.
  void mutate([['a']])
  void mutate()

  void [data, error, size, isValidating, isLoading]

  useEffect(() => () => {})
}

// Keep the component referenced for the type-level exercise.
void Comp

// The serialized key helper is unchanged.
const serialized: string = unstable_serialize(getKey)
void serialized

// The response type exposes the new cancel method alongside the legacy surface.
type ResponseShape = SWRInfiniteResponse<Page, Error>
type HasCancel = ResponseShape['cancel']
type HasSetSize = ResponseShape['setSize']
const _cancel: HasCancel = (() =>
  Promise.resolve({} as SWRInfiniteSetSizeResult<Page>)) as HasCancel
const _setSize: HasSetSize = (() => Promise.resolve([])) as HasSetSize
void [_cancel, _setSize]
