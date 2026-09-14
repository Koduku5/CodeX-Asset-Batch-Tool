import * as React from "react"

import { ALL_GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import type {
  GalleryAdapterLike,
  GalleryAssetType,
  GalleryBrowseItem,
  GalleryStyle,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import { createGalleryRequestId } from "@/services/gallery-request-id.mjs"

const PAGE_SIZE = 48
const SEARCH_DEBOUNCE_MS = 250
const REBUILDABLE_PROJECTION_ERRORS = new Set([
  "GALLERY_BROWSE_PROJECTION_MISSING",
  "GALLERY_BROWSE_PROJECTION_INVALID",
])

const itemStyle = (item: GalleryBrowseItem): GalleryStyle => ({
  galleryStyleId: item.galleryStyleId,
  entityId: item.entityId,
  entity: item.entity,
  name: item.name,
  description: "",
  assetType: item.assetType,
  assetId: item.assetId,
  imageAssetId: item.imageAssetId,
  currentImageId: item.currentImageId,
  coverImageId: item.coverImageId,
  entityStyleCount: item.entityStyleCount,
  ...(item.source.creationProjectId ? {
    creationSource: {
      projectId: item.source.creationProjectId,
      seasonNumber: item.source.creationSeasonNumber,
      galleryStyleId: item.galleryStyleId,
    },
  } : {}),
  ...(item.source.firstFormalProjectId
    && item.source.firstFormalAssetId
    && item.source.firstFormalAssetType ? {
      firstFormalBinding: {
        projectId: item.source.firstFormalProjectId,
        seasonNumber: item.source.firstFormalSeasonNumber,
        assetId: item.source.firstFormalAssetId,
        assetType: item.source.firstFormalAssetType,
      },
    } : {}),
})

export function useGalleryBrowse({
  adapter,
  enabled,
  enabledTypes,
  open,
  projectId,
  query,
  view,
  entityId,
}: {
  adapter: GalleryAdapterLike
  enabled: boolean
  enabledTypes: ReadonlySet<GalleryAssetType>
  open: boolean
  projectId: string | null
  query: string
  view: "styles" | "entities"
  entityId: string | null
}) {
  const [items, setItems] = React.useState<readonly GalleryBrowseItem[]>([])
  const [generation, setGeneration] = React.useState<string | null>(null)
  const [nextOffset, setNextOffset] = React.useState<number | null>(null)
  const [total, setTotal] = React.useState(0)
  const [loading, setLoading] = React.useState(false)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [refreshing, setRefreshing] = React.useState(false)
  const [error, setError] = React.useState("")
  const requestVersion = React.useRef(0)
  const itemsRef = React.useRef<readonly GalleryBrowseItem[]>([])
  itemsRef.current = items
  const initialLoadKey = React.useRef("")
  const generationRef = React.useRef<string | null>(null)
  generationRef.current = generation
  const nextOffsetRef = React.useRef<number | null>(null)
  nextOffsetRef.current = nextOffset
  const filterKey = `${view}\0${entityId ?? ""}\0${query.trim()}\0${ALL_GALLERY_ASSET_TYPES.filter((type) => (
    enabledTypes.has(type)
  )).join(",")}`
  const activeContext = React.useRef({ projectId, filterKey })
  activeContext.current = { projectId, filterKey }

  const load = React.useCallback(async ({
    append = false,
    rebuild = false,
  }: { append?: boolean; rebuild?: boolean } = {}) => {
    if (!enabled || !open || !projectId) return
    const request = ++requestVersion.current
    const requestProjectId = projectId
    const requestFilterKey = filterKey
    const offset = append ? nextOffsetRef.current : 0
    const expectedGeneration = append ? generationRef.current : null
    if (append && (offset === null || !expectedGeneration)) return
    const interactionId = createGalleryRequestId()
    setError("")
    if (append) setLoadingMore(true)
    else if (itemsRef.current.length) setRefreshing(true)
    else setLoading(true)
    try {
      if (rebuild) {
        await adapter.rebuildBrowseProjection({ projectId, interactionId })
      }
      const readPage = () => adapter.listBrowsePage({
        projectId,
        types: ALL_GALLERY_ASSET_TYPES.filter((type) => enabledTypes.has(type)),
        query: query.trim(),
        limit: PAGE_SIZE,
        offset: offset ?? 0,
        view,
        entityId,
        expectedGeneration,
        interactionId,
      })
      let page
      try {
        page = await readPage()
      } catch (readError) {
        const code = (readError as { code?: string })?.code
        if (append || !REBUILDABLE_PROJECTION_ERRORS.has(code ?? "")) throw readError
        await adapter.rebuildBrowseProjection({ projectId, interactionId })
        page = await readPage()
      }
      if (request !== requestVersion.current
        || activeContext.current.projectId !== requestProjectId
        || activeContext.current.filterKey !== requestFilterKey) return
      if (expectedGeneration && page.generation !== expectedGeneration) {
        throw Object.assign(new Error("图库浏览投影已更新"), {
          code: "GALLERY_BROWSE_GENERATION_CHANGED",
        })
      }
      setItems((current) => append
        ? [...current, ...page.items.filter((item) => !current.some((existing) => (
          existing.galleryStyleId === item.galleryStyleId
        )))]
        : page.items)
      generationRef.current = page.generation
      setGeneration(page.generation)
      nextOffsetRef.current = page.page.nextOffset
      setNextOffset(page.page.nextOffset)
      setTotal(page.page.total)
    } catch (loadError) {
      if (request !== requestVersion.current
        || activeContext.current.projectId !== requestProjectId
        || activeContext.current.filterKey !== requestFilterKey) return
      if (append && (loadError as { code?: string })?.code === "GALLERY_BROWSE_GENERATION_CHANGED") {
        generationRef.current = null
        nextOffsetRef.current = null
        setGeneration(null)
        setNextOffset(null)
        void load()
        return
      }
      setError(safeMessage(loadError, "图库浏览目录读取失败"))
    } finally {
      if (request === requestVersion.current
        && activeContext.current.projectId === requestProjectId
        && activeContext.current.filterKey === requestFilterKey) {
        setLoading(false)
        setLoadingMore(false)
        setRefreshing(false)
      }
    }
  }, [adapter, enabled, enabledTypes, entityId, filterKey, open, projectId, query, view])

  React.useEffect(() => {
    requestVersion.current += 1
    initialLoadKey.current = ""
    setItems([])
    setGeneration(null)
    setNextOffset(null)
    setTotal(0)
    setError("")
    setLoading(false)
    setLoadingMore(false)
    setRefreshing(false)
  }, [enabled, entityId, open, projectId, view])

  React.useEffect(() => {
    if (!enabled || !open || !projectId) return
    const key = `${projectId}:${filterKey}`
    const firstLoad = initialLoadKey.current === ""
    initialLoadKey.current = key
    const timer = window.setTimeout(() => void load(), firstLoad ? 0 : SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [enabled, filterKey, load, open, projectId])

  const loadMore = React.useCallback(() => load({ append: true }), [load])
  const invalidate = React.useCallback(() => load(), [load])
  const refresh = React.useCallback(() => load({ rebuild: true }), [load])
  const retry = React.useCallback(() => load(), [load])

  return {
    error,
    hasMore: nextOffset !== null && !loading && !loadingMore && !refreshing,
    loading,
    loadingMore,
    loadMore,
    invalidate,
    ready: generation !== null,
    refresh,
    refreshing,
    retry,
    styles: React.useMemo(() => items.map(itemStyle), [items]),
    total,
  }
}
