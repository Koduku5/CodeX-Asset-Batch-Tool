import * as React from "react"

import { ALL_GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import type {
  GalleryAdapterLike,
  GalleryAssetType,
  GalleryBrowseItem,
  GalleryBrowseStyle,
  GalleryBrowseMaintenanceStatus,
  GalleryBrowseSync,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import {
  createGalleryCommitGate,
  createGalleryReadScope,
} from "@/services/gallery-read-lifecycle.mjs"
import { createGalleryRequestId } from "@/services/gallery-request-id.mjs"

const PAGE_SIZE = 48
const SEARCH_DEBOUNCE_MS = 250
const REBUILDABLE_PROJECTION_ERRORS = new Set([
  "GALLERY_BROWSE_PROJECTION_MISSING",
  "GALLERY_BROWSE_PROJECTION_INVALID",
])

const itemStyle = (item: GalleryBrowseItem): GalleryBrowseStyle => ({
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
  ...(item.source.currentImageSource ? {
    currentImageSource: item.source.currentImageSource,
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
  adapter: Pick<GalleryAdapterLike, "listBrowsePage" | "rebuildBrowseProjection" | "getBrowseMaintenanceStatus">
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
  const [maintaining, setMaintaining] = React.useState(false)
  const [sync, setSync] = React.useState<GalleryBrowseSync | null>(null)
  const [maintenance, setMaintenance] = React.useState<GalleryBrowseMaintenanceStatus | null>(null)
  const [error, setError] = React.useState("")
  const [commitGate] = React.useState(createGalleryCommitGate)
  const [readScope] = React.useState(createGalleryReadScope)
  const maintenanceReloadRequested = React.useRef(false)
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

  React.useLayoutEffect(() => {
    commitGate.invalidate()
    readScope.cancel("browse")
    setLoading(false)
    setLoadingMore(false)
    setRefreshing(false)
    setMaintaining(false)
  }, [commitGate, filterKey, open, projectId, readScope])

  const load = React.useCallback(async ({
    append = false,
    rebuild = false,
  }: { append?: boolean; rebuild?: boolean } = {}) => {
    if (!enabled || !open || !projectId) return
    const requestProjectId = projectId
    const requestFilterKey = filterKey
    const offset = append ? nextOffsetRef.current : 0
    const expectedGeneration = append ? generationRef.current : null
    if (append && (offset === null || !expectedGeneration)) return
    const requestContextKey = `${requestProjectId}\0${requestFilterKey}`
    const request = commitGate.begin(requestContextKey)
    const isCurrent = () => commitGate.isCurrent(
      request,
      `${activeContext.current.projectId ?? ""}\0${activeContext.current.filterKey}`,
    )
    const read = readScope.start("browse")
    const interactionId = createGalleryRequestId()
    setError("")
    if (append) setLoadingMore(true)
    else if (itemsRef.current.length) setRefreshing(true)
    else setLoading(true)
    try {
      const rebuildProjection = async () => {
        setMaintaining(true)
        try {
          await adapter.rebuildBrowseProjection({ projectId, interactionId })
        } finally {
          if (isCurrent() && !read.signal.aborted) setMaintaining(false)
        }
      }
      if (rebuild) {
        await rebuildProjection()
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
        signal: read.signal,
      })
      let page
      try {
        page = await readPage()
      } catch (readError) {
        const code = (readError as { code?: string })?.code
        if (append || !REBUILDABLE_PROJECTION_ERRORS.has(code ?? "")) throw readError
        await rebuildProjection()
        page = await readPage()
      }
      if (!isCurrent()) return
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
      setSync(page.sync)
      if (page.sync.status === "ready") maintenanceReloadRequested.current = false
    } catch (loadError) {
      if (!isCurrent()) return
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
      read.finish()
      if (isCurrent()) {
        setLoading(false)
        setLoadingMore(false)
        setRefreshing(false)
      }
    }
  }, [adapter, commitGate, enabled, enabledTypes, entityId, filterKey, open, projectId, query, readScope, view])

  React.useEffect(() => {
    readScope.cancelAll()
    commitGate.invalidate()
    initialLoadKey.current = ""
    setItems([])
    setGeneration(null)
    setNextOffset(null)
    setTotal(0)
    setError("")
    setLoading(false)
    setLoadingMore(false)
    setRefreshing(false)
    setMaintaining(false)
    setSync(null)
    setMaintenance(null)
    maintenanceReloadRequested.current = false
  }, [commitGate, enabled, entityId, open, projectId, readScope, view])

  React.useEffect(() => {
    if (!enabled || !open || !projectId) return
    const key = `${projectId}:${filterKey}`
    const firstLoad = initialLoadKey.current === ""
    initialLoadKey.current = key
    const timer = window.setTimeout(() => void load(), firstLoad ? 0 : SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [enabled, filterKey, load, open, projectId])

  React.useEffect(() => {
    if (!enabled || !open || !projectId || !adapter.getBrowseMaintenanceStatus
      || (!refreshing && !maintaining && sync?.status !== "syncing")) return
    let cancelled = false
    let reloaded = false
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      const read = readScope.start("maintenance")
      try {
        const status = await adapter.getBrowseMaintenanceStatus!({ projectId, signal: read.signal })
        if (cancelled || activeContext.current.projectId !== projectId) return
        setMaintenance(status)
        if (status.state === "failed") {
          setSync((current) => current ? {
            status: "failed",
            updatedAt: current.updatedAt,
            phase: status.phase,
            processed: status.processed,
            total: status.total,
            error: status.error,
          } : current)
        }
        if (status.state === "ready" && sync?.status === "syncing"
          && !reloaded && !maintenanceReloadRequested.current) {
          reloaded = true
          maintenanceReloadRequested.current = true
          void load()
        }
      } catch {
        // The foreground rebuild/read remains the source of user-facing errors.
      } finally {
        polling = false
        read.finish()
      }
    }
    void poll()
    const timer = window.setInterval(() => void poll(), 150)
    return () => {
      cancelled = true
      readScope.cancel("maintenance")
      window.clearInterval(timer)
    }
  }, [adapter, enabled, load, maintaining, open, projectId, readScope, refreshing, sync?.status])

  const loadMore = React.useCallback(() => load({ append: true }), [load])
  const invalidate = React.useCallback(() => load(), [load])
  const refresh = React.useCallback(() => load({ rebuild: true }), [load])
  const retry = React.useCallback(() => load(), [load])

  return {
    error,
    hasMore: nextOffset !== null && !loading && !loadingMore && !refreshing && !maintaining,
    loading,
    loadingMore,
    loadMore,
    invalidate,
    ready: generation !== null,
    refresh,
    refreshing: refreshing || maintaining,
    retry,
    sync,
    maintenance,
    styles: React.useMemo(() => items.map(itemStyle), [items]),
    total,
  }
}
