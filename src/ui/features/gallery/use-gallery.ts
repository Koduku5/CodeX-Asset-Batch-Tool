import * as React from "react"

import { ALL_GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryAssetType,
  GalleryImageDetail,
  GalleryNotify,
  GalleryState,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/features/workbench/workbench-utils"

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
  const [loading, setLoading] = React.useState(false)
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
  const stateRequest = React.useRef(0)
  const contextVersion = React.useRef(0)
  const detailCache = React.useRef(new Map<string, GalleryImageDetail>())
  const detailRequests = React.useRef(new Map<string, Promise<GalleryImageDetail | null>>())

  const loadState = React.useCallback(async ({ background = false } = {}) => {
    if (!open || !projectId) return
    const request = ++stateRequest.current
    setError("")
    if (background) setRefreshing(true)
    else setLoading(true)
    try {
      const next = await adapter.getState({ projectId })
      if (request === stateRequest.current) setState(next)
    } catch (loadError) {
      if (request === stateRequest.current) setError(safeMessage(loadError, "图库读取失败"))
    } finally {
      if (request === stateRequest.current) {
        setLoading(false)
        setRefreshing(false)
      }
    }
  }, [adapter, open, projectId])

  React.useEffect(() => {
    stateRequest.current += 1
    contextVersion.current += 1
    detailCache.current.clear()
    detailRequests.current.clear()
    setState(null)
    setError("")
    setLoading(false)
    setRefreshing(false)
    setSelectedImageIds(new Set())
    setLightboxAssetId(null)
    setUpdatingImageId(null)
    setDetailsByImageId(new Map())
    setDetailLoadingIds(new Set())
    setDetailErrors(new Map())
    if (open && projectId) void loadState()
  }, [loadState, open, projectId])

  React.useEffect(() => {
    if (!state) return
    const currentIds = new Set(state.assets.map((asset) => asset.currentImageId))
    setSelectedImageIds((selected) => {
      const next = new Set([...selected].filter((imageId) => currentIds.has(imageId)))
      return next.size === selected.size ? selected : next
    })
  }, [state])

  const visibleAssets = React.useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase()
    return [...(state?.assets ?? [])]
      .filter((asset) => enabledTypes.has(asset.assetType))
      .filter((asset) => !normalizedQuery
        || asset.assetId.toLocaleLowerCase().includes(normalizedQuery)
        || asset.assetName.toLocaleLowerCase().includes(normalizedQuery))
      .sort((left, right) => left.assetId.localeCompare(right.assetId, "zh-CN"))
  }, [enabledTypes, query, state?.assets])

  const lightboxAsset = React.useMemo(
    () => state?.assets.find((asset) => asset.assetId === lightboxAssetId) ?? null,
    [lightboxAssetId, state?.assets],
  )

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
    if (!projectId) return Promise.resolve(null)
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
        if (requestContext !== contextVersion.current) return null
        detailCache.current.set(imageId, detail)
        setDetailsByImageId(new Map(detailCache.current))
        return detail
      })
      .catch((detailError) => {
        if (requestContext === contextVersion.current) {
          setDetailErrors((current) => new Map(current).set(
            imageId,
            safeMessage(detailError, "提示词读取失败"),
          ))
        }
        return null
      })
      .finally(() => {
        detailRequests.current.delete(imageId)
        if (requestContext === contextVersion.current) {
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

  const setCurrentVersion = React.useCallback(async (asset: GalleryAsset, imageId: string) => {
    if (!projectId || imageId === asset.currentImageId) return false
    setUpdatingImageId(imageId)
    try {
      await adapter.setCurrent({ projectId, imageId })
      notify(`已将 ${asset.assetName} 的所选版本设为图库当前版本`)
      await loadState({ background: true })
      return true
    } catch (updateError) {
      notify(safeMessage(updateError, "设置当前版本失败"), "error")
      return false
    } finally {
      setUpdatingImageId(null)
    }
  }, [adapter, loadState, notify, projectId])

  return {
    clearSelection: () => setSelectedImageIds(new Set()),
    detailErrors,
    detailLoadingIds,
    detailsByImageId,
    enabledTypes,
    error,
    lightboxAsset,
    loadImageDetail,
    loading,
    openLightbox: (assetId: string) => setLightboxAssetId(assetId),
    projectId,
    query,
    refresh: () => loadState({ background: Boolean(state) }),
    refreshing,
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
