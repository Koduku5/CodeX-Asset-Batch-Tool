import * as React from "react"

import { ALL_GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryAssetType,
  GalleryState,
} from "@/features/gallery/gallery-types"
import type { VersionPageState } from "@/features/gallery/use-gallery-version-pages"
import { safeMessage } from "@/lib/error-message"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"

const GALLERY_PAGE_SIZE = 48
const SEARCH_DEBOUNCE_MS = 250

type SharedRef<T> = { current: T }

export function useGalleryAssetPages({
  activeProjectId,
  adapter,
  autoLoad,
  contextVersion,
  enabledTypes,
  knownAssets,
  invalidationVersion,
  open,
  projectId,
  query,
  setSelectedImageIds,
  setVersionPages,
  versionRequests,
}: {
  activeProjectId: SharedRef<string | null>
  adapter: Pick<GalleryAdapterLike, "listPage">
  autoLoad: boolean
  contextVersion: SharedRef<number>
  enabledTypes: ReadonlySet<GalleryAssetType>
  knownAssets: SharedRef<Map<string, GalleryAsset>>
  invalidationVersion: number
  open: boolean
  projectId: string | null
  query: string
  setSelectedImageIds: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>
  setVersionPages: React.Dispatch<React.SetStateAction<ReadonlyMap<string, VersionPageState>>>
  versionRequests: SharedRef<Map<string, number>>
}) {
  const [state, setState] = React.useState<GalleryState | null>(null)
  const [totalAssets, setTotalAssets] = React.useState(0)
  const [nextOffset, setNextOffset] = React.useState<number | null>(null)
  const [assetGeneration, setAssetGeneration] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [refreshing, setRefreshing] = React.useState(false)
  const [error, setError] = React.useState("")
  const stateRequest = React.useRef(0)
  const [readScope] = React.useState(createGalleryReadScope)
  const initialRefreshKey = React.useRef("")
  const assetGenerationRef = React.useRef<string | null>(null)
  assetGenerationRef.current = assetGeneration
  const filterKey = `${query.trim()}\0${ALL_GALLERY_ASSET_TYPES.filter((type) => (
    enabledTypes.has(type)
  )).join(',')}`
  const activeFilterKey = React.useRef(filterKey)
  activeFilterKey.current = filterKey

  React.useLayoutEffect(() => {
    stateRequest.current += 1
    readScope.cancel("assets")
    setLoading(false)
    setLoadingMore(false)
    setRefreshing(false)
  }, [filterKey, readScope])

  const loadPage = React.useCallback(async ({
    append = false,
    background = false,
    forceRefresh = false,
    offset = 0,
  } = {}) => {
    if (!open || !projectId || activeProjectId.current !== projectId) return
    const requestProjectId = projectId
    const requestContext = contextVersion.current
    const requestFilterKey = activeFilterKey.current
    const expectedGeneration = append ? assetGenerationRef.current : null
    if (append && (!expectedGeneration || offset <= 0)) return
    const read = readScope.start("assets")
    if (!append) {
      assetGenerationRef.current = null
      setAssetGeneration(null)
      setNextOffset(null)
    }
    const request = ++stateRequest.current
    setError("")
    if (append) setLoadingMore(true)
    else if (background) setRefreshing(true)
    else setLoading(true)
    try {
      const page = await adapter.listPage({
        projectId,
        types: ALL_GALLERY_ASSET_TYPES.filter((type) => enabledTypes.has(type)),
        query: query.trim(),
        limit: GALLERY_PAGE_SIZE,
        offset,
        refresh: forceRefresh,
        expectedGeneration,
        signal: read.signal,
      })
      if (request !== stateRequest.current
        || requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId
        || activeFilterKey.current !== requestFilterKey) return
      if (expectedGeneration && page.generation !== expectedGeneration) {
        throw Object.assign(new Error("图库资产集已变化"), { code: "GALLERY_PAGE_CHANGED" })
      }
      for (const asset of page.assets) {
        const previous = knownAssets.current.get(asset.assetId)
        if (previous?.versionGeneration
          && previous.versionGeneration !== asset.versionGeneration) {
          versionRequests.current.set(
            asset.assetId,
            (versionRequests.current.get(asset.assetId) ?? 0) + 1,
          )
        }
        knownAssets.current.set(asset.assetId, asset)
      }
      setVersionPages((current) => {
        const next = new Map(current)
        for (const asset of page.assets) {
          const loaded = next.get(asset.assetId)
          if (loaded && asset.versionGeneration
            && loaded.generation !== asset.versionGeneration) next.delete(asset.assetId)
        }
        return next
      })
      setState((current) => {
        const assets = append
          ? [...(current?.assets ?? []), ...page.assets.filter((asset) => (
            !current?.assets.some((existing) => existing.assetId === asset.assetId)
          ))]
          : [...page.assets]
        return { version: 1, projectId: page.projectId, assets }
      })
      setTotalAssets(page.page.total)
      setNextOffset(page.page.nextOffset)
      assetGenerationRef.current = page.generation
      setAssetGeneration(page.generation)
    } catch (loadError) {
      if (request === stateRequest.current
        && requestContext === contextVersion.current
        && activeProjectId.current === requestProjectId
        && activeFilterKey.current === requestFilterKey) {
        if (append && (loadError as { code?: string })?.code === "GALLERY_PAGE_CHANGED") {
          knownAssets.current.clear()
          assetGenerationRef.current = null
          setAssetGeneration(null)
          setState({ version: 1, projectId: requestProjectId, assets: [] })
          setTotalAssets(0)
          setNextOffset(null)
          setSelectedImageIds(new Set())
          setVersionPages(new Map())
          void loadPage({ forceRefresh: true })
          return
        }
        setError(safeMessage(loadError, "图库读取失败"))
      }
    } finally {
      read.finish()
      if (request === stateRequest.current
        && requestContext === contextVersion.current
        && activeProjectId.current === requestProjectId
        && activeFilterKey.current === requestFilterKey) {
        setLoading(false)
        setLoadingMore(false)
        setRefreshing(false)
      }
    }
  }, [
    activeProjectId,
    adapter,
    contextVersion,
    enabledTypes,
    knownAssets,
    open,
    projectId,
    query,
    readScope,
    setSelectedImageIds,
    setVersionPages,
    versionRequests,
  ])

  React.useEffect(() => {
    readScope.cancelAll()
    stateRequest.current += 1
    initialRefreshKey.current = ""
    setState(null)
    setTotalAssets(0)
    setNextOffset(null)
    assetGenerationRef.current = null
    setAssetGeneration(null)
    setError("")
    setLoading(false)
    setLoadingMore(false)
    setRefreshing(false)
  }, [invalidationVersion, open, projectId, readScope])

  React.useEffect(() => {
    if (!autoLoad || !open || !projectId) return
    assetGenerationRef.current = null
    setAssetGeneration(null)
    setNextOffset(null)
    const key = `${projectId}:${contextVersion.current}`
    const firstLoad = initialRefreshKey.current !== key
    initialRefreshKey.current = key
    const timer = window.setTimeout(() => {
      void loadPage()
    }, firstLoad ? 0 : SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [autoLoad, contextVersion, enabledTypes, loadPage, open, projectId, query])

  const refresh = React.useCallback(() => loadPage({
    background: Boolean(state),
    forceRefresh: true,
  }), [loadPage, state])

  return {
    error,
    hasMoreAssets: nextOffset !== null && !loading && !loadingMore && !refreshing,
    loadMoreAssets: () => nextOffset === null || loading || loadingMore || refreshing
      ? Promise.resolve()
      : loadPage({ append: true, offset: nextOffset }),
    loadPage,
    loading,
    loadingMore,
    matchingAssetCount: totalAssets,
    refresh,
    refreshing,
    setState,
    state,
    visibleAssets: state?.assets ?? [],
  }
}
