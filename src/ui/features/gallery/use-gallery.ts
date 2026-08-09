import * as React from "react"

import { ALL_GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryAssetType,
  GalleryImageDetail,
  GalleryNotify,
  GalleryState,
  GalleryVersion,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/features/workbench/workbench-utils"

const GALLERY_PAGE_SIZE = 48
const SEARCH_DEBOUNCE_MS = 250

type VersionPageState = {
  versions: readonly GalleryVersion[]
  total: number
  nextOffset: number | null
  generation: string | null
  loading: boolean
  error: string
}

export function useGallery({
  adapter,
  notify,
  open,
  projectId,
}: {
  adapter: GalleryAdapterLike
  notify: GalleryNotify
  open: boolean
  projectId: string | null
}) {
  const [state, setState] = React.useState<GalleryState | null>(null)
  const [totalAssets, setTotalAssets] = React.useState(0)
  const [nextOffset, setNextOffset] = React.useState<number | null>(null)
  const [assetGeneration, setAssetGeneration] = React.useState<string | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [loadingMore, setLoadingMore] = React.useState(false)
  const [refreshing, setRefreshing] = React.useState(false)
  const [error, setError] = React.useState("")
  const [query, setQuery] = React.useState("")
  const [enabledTypes, setEnabledTypes] = React.useState<ReadonlySet<GalleryAssetType>>(
    () => new Set(ALL_GALLERY_ASSET_TYPES),
  )
  const [selectedImageIds, setSelectedImageIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [lightboxAssetId, setLightboxAssetId] = React.useState<string | null>(null)
  const [updatingImageId, setUpdatingImageId] = React.useState<string | null>(null)
  const [detailsByImageId, setDetailsByImageId] = React.useState<ReadonlyMap<string, GalleryImageDetail>>(
    () => new Map(),
  )
  const [detailLoadingIds, setDetailLoadingIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [detailErrors, setDetailErrors] = React.useState<ReadonlyMap<string, string>>(
    () => new Map(),
  )
  const [versionPages, setVersionPages] = React.useState<ReadonlyMap<string, VersionPageState>>(
    () => new Map(),
  )
  const stateRequest = React.useRef(0)
  const contextVersion = React.useRef(0)
  const activeProjectId = React.useRef(projectId)
  activeProjectId.current = projectId
  const initialRefreshKey = React.useRef("")
  const knownAssets = React.useRef(new Map<string, GalleryAsset>())
  const detailCache = React.useRef(new Map<string, GalleryImageDetail>())
  const detailRequests = React.useRef(new Map<string, Promise<GalleryImageDetail | null>>())
  const versionRequests = React.useRef(new Map<string, number>())
  const assetGenerationRef = React.useRef<string | null>(null)
  assetGenerationRef.current = assetGeneration
  const versionPagesRef = React.useRef<ReadonlyMap<string, VersionPageState>>(versionPages)
  versionPagesRef.current = versionPages
  const filterKey = `${query.trim()}\0${ALL_GALLERY_ASSET_TYPES.filter((type) => (
    enabledTypes.has(type)
  )).join(',')}`
  const activeFilterKey = React.useRef(filterKey)
  activeFilterKey.current = filterKey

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
      if (request === stateRequest.current
        && requestContext === contextVersion.current
        && activeProjectId.current === requestProjectId
        && activeFilterKey.current === requestFilterKey) {
        setLoading(false)
        setLoadingMore(false)
        setRefreshing(false)
      }
    }
  }, [adapter, enabledTypes, open, projectId, query])

  React.useEffect(() => {
    stateRequest.current += 1
    contextVersion.current += 1
    initialRefreshKey.current = ""
    knownAssets.current.clear()
    detailCache.current.clear()
    detailRequests.current.clear()
    versionRequests.current.clear()
    setState(null)
    setTotalAssets(0)
    setNextOffset(null)
    assetGenerationRef.current = null
    setAssetGeneration(null)
    setError("")
    setLoading(false)
    setLoadingMore(false)
    setRefreshing(false)
    setSelectedImageIds(new Set())
    setLightboxAssetId(null)
    setUpdatingImageId(null)
    setDetailsByImageId(new Map())
    setDetailLoadingIds(new Set())
    setDetailErrors(new Map())
    setVersionPages(new Map())
  }, [open, projectId])

  React.useEffect(() => {
    if (!open || !projectId) return
    assetGenerationRef.current = null
    setAssetGeneration(null)
    setNextOffset(null)
    const key = `${projectId}:${contextVersion.current}`
    const firstLoad = initialRefreshKey.current !== key
    initialRefreshKey.current = key
    const timer = window.setTimeout(() => {
      void loadPage({ forceRefresh: firstLoad })
    }, firstLoad ? 0 : SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [enabledTypes, loadPage, open, projectId, query])

  const visibleAssets = state?.assets ?? []
  const lightboxAsset = React.useMemo(() => {
    if (!lightboxAssetId) return null
    const base = knownAssets.current.get(lightboxAssetId)
    if (!base) return null
    const loaded = versionPages.get(lightboxAssetId)
    if (!loaded || (base.versionGeneration
      && loaded.generation !== base.versionGeneration)) return base
    const versions = new Map(loaded.versions.map((version) => [version.imageId, version]))
    for (const version of base.versions) versions.set(version.imageId, version)
    return { ...base, versionCount: loaded.total, versions: [...versions.values()] }
  }, [lightboxAssetId, state?.assets, versionPages])
  const selectedAssets = React.useMemo(() => {
    const byImageId = new Map(
      [...knownAssets.current.values()].map((asset) => [asset.currentImageId, asset]),
    )
    return [...selectedImageIds].flatMap((imageId) => {
      const asset = byImageId.get(imageId)
      return asset ? [asset] : []
    })
  }, [selectedImageIds, state?.assets])

  const toggleType = React.useCallback((assetType: GalleryAssetType, checked: boolean) => {
    setEnabledTypes((current) => {
      const next = new Set(current)
      if (checked) next.add(assetType)
      else next.delete(assetType)
      return next
    })
  }, [])

  const toggleSelection = React.useCallback((imageId: string, checked: boolean) => {
    if (checked && !selectedImageIds.has(imageId) && selectedImageIds.size >= 50) {
      notify("单次返修最多选择 50 张图片", "warning")
      return
    }
    setSelectedImageIds((current) => {
      const next = new Set(current)
      if (checked) next.add(imageId)
      else next.delete(imageId)
      return next
    })
  }, [notify, selectedImageIds])

  const loadImageDetail = React.useCallback((imageId: string) => {
    if (!projectId || activeProjectId.current !== projectId) return Promise.resolve(null)
    const requestProjectId = projectId
    const cached = detailCache.current.get(imageId)
    if (cached) return Promise.resolve(cached)
    const pending = detailRequests.current.get(imageId)
    if (pending) return pending
    const requestContext = contextVersion.current
    setDetailLoadingIds((current) => new Set(current).add(imageId))
    setDetailErrors((current) => {
      const next = new Map(current)
      next.delete(imageId)
      return next
    })
    const request = adapter.getImageDetail({ projectId, imageId })
      .then((detail) => {
        if (requestContext !== contextVersion.current
          || activeProjectId.current !== requestProjectId) return null
        detailCache.current.set(imageId, detail)
        setDetailsByImageId(new Map(detailCache.current))
        return detail
      })
      .catch((detailError) => {
        if (requestContext === contextVersion.current
          && activeProjectId.current === requestProjectId) {
          setDetailErrors((current) => new Map(current).set(
            imageId,
            safeMessage(detailError, "提示词读取失败"),
          ))
        }
        return null
      })
      .finally(() => {
        detailRequests.current.delete(imageId)
        if (requestContext === contextVersion.current
          && activeProjectId.current === requestProjectId) {
          setDetailLoadingIds((current) => {
            const next = new Set(current)
            next.delete(imageId)
            return next
          })
        }
      })
    detailRequests.current.set(imageId, request)
    return request
  }, [adapter, projectId])

  const loadAssetVersions = React.useCallback(async (assetId: string, offset = 0) => {
    if (!projectId || activeProjectId.current !== projectId) return
    const requestProjectId = projectId
    const requestContext = contextVersion.current
    const requestVersion = (versionRequests.current.get(assetId) ?? 0) + 1
    versionRequests.current.set(assetId, requestVersion)
    const expectedGeneration = offset
      ? versionPagesRef.current.get(assetId)?.generation ?? null
      : knownAssets.current.get(assetId)?.versionGeneration ?? null
    if (offset > 0 && !expectedGeneration) return
    setVersionPages((current) => new Map(current).set(assetId, {
      versions: offset ? current.get(assetId)?.versions ?? [] : [],
      total: current.get(assetId)?.total ?? 0,
      nextOffset: current.get(assetId)?.nextOffset ?? null,
      generation: current.get(assetId)?.generation ?? null,
      loading: true,
      error: "",
    }))
    try {
      const page = await adapter.listVersions({
        projectId,
        assetId,
        limit: 50,
        offset,
        expectedGeneration,
      })
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId
        || versionRequests.current.get(assetId) !== requestVersion) return
      if (expectedGeneration && page.generation !== expectedGeneration) {
        throw Object.assign(new Error("图库版本集已变化"), {
          code: "GALLERY_VERSION_PAGE_CHANGED",
        })
      }
      const base = knownAssets.current.get(assetId)
      if (base) {
        knownAssets.current.set(assetId, page.asset)
        setState((current) => current ? {
          ...current,
          assets: current.assets.map((asset) => asset.assetId === assetId ? page.asset : asset),
        } : current)
      }
      setVersionPages((current) => {
        const existing = offset ? current.get(assetId)?.versions ?? [] : []
        const merged = new Map(existing.map((version) => [version.imageId, version]))
        for (const version of page.versions) merged.set(version.imageId, version)
        for (const version of page.asset.versions) merged.set(version.imageId, version)
        return new Map(current).set(assetId, {
          versions: [...merged.values()],
          total: page.page.total,
          nextOffset: page.page.nextOffset,
          generation: page.generation,
          loading: false,
          error: "",
        })
      })
    } catch (versionError) {
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId
        || versionRequests.current.get(assetId) !== requestVersion) return
      if ((versionError as { code?: string })?.code === "GALLERY_VERSION_PAGE_CHANGED") {
        const base = knownAssets.current.get(assetId)
        if (base) {
          const stale = { ...base, versionGeneration: null }
          knownAssets.current.set(assetId, stale)
          setState((current) => current ? {
            ...current,
            assets: current.assets.map((asset) => asset.assetId === assetId ? stale : asset),
          } : current)
        }
        setVersionPages((current) => {
          const next = new Map(current)
          next.delete(assetId)
          return next
        })
        void loadAssetVersions(assetId, 0)
        return
      }
      setVersionPages((current) => {
        const existing = current.get(assetId)
        return new Map(current).set(assetId, {
          versions: existing?.versions ?? [],
          total: existing?.total ?? 0,
          nextOffset: existing?.nextOffset ?? null,
          generation: existing?.generation ?? null,
          loading: false,
          error: safeMessage(versionError, "版本历史读取失败"),
        })
      })
    }
  }, [adapter, loadPage, projectId])

  const refresh = React.useCallback(() => loadPage({
    background: Boolean(state),
    forceRefresh: true,
  }), [loadPage, state])

  const setCurrentVersion = React.useCallback(async (asset: GalleryAsset, imageId: string) => {
    if (!projectId || activeProjectId.current !== projectId || imageId === asset.currentImageId) return false
    const requestProjectId = projectId
    const requestContext = contextVersion.current
    setUpdatingImageId(imageId)
    try {
      await adapter.setCurrent({ projectId, imageId })
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId) return false
      setSelectedImageIds((current) => {
        const next = new Set(current)
        next.delete(asset.currentImageId)
        return next
      })
      const base = knownAssets.current.get(asset.assetId) ?? asset
      const selected = asset.versions.find((version) => version.imageId === imageId)
      const summaryVersions = [
        ...(selected ? [selected] : []),
        ...base.versions.filter((version) => version.imageId !== imageId),
      ].slice(0, 8).map((version) => ({
        ...version,
        reviewStatus: version.imageId === imageId
          ? "current" as const
          : version.reviewStatus === "current" ? "history" as const : version.reviewStatus,
      }))
      const updated: GalleryAsset = {
        ...base,
        currentImageId: imageId,
        pendingReviewCount: Math.max(
          0,
          base.pendingReviewCount - (selected?.reviewStatus === "pending" ? 1 : 0),
        ),
        versionGeneration: null,
        versions: summaryVersions,
      }
      knownAssets.current.set(asset.assetId, updated)
      setState((current) => current ? {
        ...current,
        assets: current.assets.map((item) => item.assetId === asset.assetId ? updated : item),
      } : current)
      versionRequests.current.set(
        asset.assetId,
        (versionRequests.current.get(asset.assetId) ?? 0) + 1,
      )
      setVersionPages((current) => {
        const next = new Map(current)
        next.delete(asset.assetId)
        return next
      })
      notify(`已将 ${asset.assetName} 的所选版本设为图库当前版本`)
      await Promise.all([
        loadAssetVersions(asset.assetId, 0),
        loadPage({ background: true, forceRefresh: true }),
      ])
      return true
    } catch (updateError) {
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId) return false
      notify(safeMessage(updateError, "设置当前版本失败"), "error")
      return false
    } finally {
      if (requestContext === contextVersion.current
        && activeProjectId.current === requestProjectId) setUpdatingImageId(null)
    }
  }, [adapter, loadAssetVersions, loadPage, notify, projectId])

  return {
    clearSelection: () => setSelectedImageIds(new Set()),
    detailErrors,
    detailLoadingIds,
    detailsByImageId,
    enabledTypes,
    error,
    hasMoreAssets: nextOffset !== null && !loading && !loadingMore && !refreshing,
    lightboxAsset,
    loadImageDetail,
    loading,
    loadingMore,
    loadMoreAssets: () => nextOffset === null || loading || loadingMore || refreshing
      ? Promise.resolve()
      : loadPage({ append: true, offset: nextOffset }),
    matchingAssetCount: totalAssets,
    loadMoreVersions: () => {
      if (!lightboxAssetId) return Promise.resolve()
      const page = versionPages.get(lightboxAssetId)
      return page?.nextOffset === null || page?.loading
        ? Promise.resolve()
        : loadAssetVersions(lightboxAssetId, page?.nextOffset ?? 0)
    },
    lightboxVersionError: lightboxAssetId ? versionPages.get(lightboxAssetId)?.error ?? "" : "",
    lightboxVersionsLoading: lightboxAssetId
      ? versionPages.get(lightboxAssetId)?.loading ?? false
      : false,
    hasMoreVersions: lightboxAssetId
      ? versionPages.get(lightboxAssetId)?.nextOffset !== null
        && versionPages.get(lightboxAssetId)?.nextOffset !== undefined
      : false,
    openLightbox: (assetId: string) => {
      setLightboxAssetId(assetId)
      void loadAssetVersions(assetId)
    },
    projectId,
    query,
    refresh,
    refreshing,
    selectedAssets,
    selectedImageIds,
    setCurrentVersion,
    setLightboxOpen: (next: boolean) => !next && setLightboxAssetId(null),
    setQuery,
    state,
    toggleSelection,
    toggleType,
    updatingImageId,
    visibleAssets,
  }
}
