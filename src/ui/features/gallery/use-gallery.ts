import * as React from "react"

import { ALL_GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryAssetType,
  GalleryNotify,
} from "@/features/gallery/gallery-types"
import { useGalleryAssetPages } from "@/features/gallery/use-gallery-asset-pages"
import { useGalleryImageDetails } from "@/features/gallery/use-gallery-image-details"
import {
  type VersionPageState,
  useGalleryVersionPages,
} from "@/features/gallery/use-gallery-version-pages"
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
  const [query, setQuery] = React.useState("")
  const [enabledTypes, setEnabledTypes] = React.useState<ReadonlySet<GalleryAssetType>>(
    () => new Set(ALL_GALLERY_ASSET_TYPES),
  )
  const [selectedImageIds, setSelectedImageIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [lightboxAssetId, setLightboxAssetId] = React.useState<string | null>(null)
  const [updatingImageId, setUpdatingImageId] = React.useState<string | null>(null)
  const [versionPages, setVersionPages] = React.useState<ReadonlyMap<string, VersionPageState>>(
    () => new Map(),
  )
  const contextVersion = React.useRef(0)
  const selectionAnchorImageId = React.useRef<string | null>(null)
  const activeProjectId = React.useRef(projectId)
  activeProjectId.current = projectId
  const knownAssets = React.useRef(new Map<string, GalleryAsset>())
  const versionRequests = React.useRef(new Map<string, number>())
  const versionPagesRef = React.useRef<ReadonlyMap<string, VersionPageState>>(versionPages)
  versionPagesRef.current = versionPages

  React.useEffect(() => {
    contextVersion.current += 1
    knownAssets.current.clear()
    versionRequests.current.clear()
    selectionAnchorImageId.current = null
    setSelectedImageIds(new Set())
    setLightboxAssetId(null)
    setUpdatingImageId(null)
    setVersionPages(new Map())
  }, [open, projectId])

  const {
    error,
    hasMoreAssets,
    loadMoreAssets,
    loadPage,
    loading,
    loadingMore,
    matchingAssetCount,
    refresh,
    refreshing,
    setState,
    state,
    visibleAssets,
  } = useGalleryAssetPages({
    activeProjectId,
    adapter,
    contextVersion,
    enabledTypes,
    knownAssets,
    open,
    projectId,
    query,
    setSelectedImageIds,
    setVersionPages,
    versionRequests,
  })
  const imageDetails = useGalleryImageDetails({
    activeProjectId,
    adapter,
    contextVersion,
    open,
    projectId,
  })
  const loadAssetVersions = useGalleryVersionPages({
    activeProjectId,
    adapter,
    contextVersion,
    knownAssets,
    projectId,
    setState,
    setVersionPages,
    versionPagesRef,
    versionRequests,
  })

  const lightboxAsset = React.useMemo(() => {
    if (!lightboxAssetId) return null
    const base = knownAssets.current.get(lightboxAssetId)
    if (!base) return null
    const loaded = versionPages.get(lightboxAssetId)
    const baseVersions = new Map(base.versions.map((version) => [version.imageId, version]))
    for (const member of base.derivationMembers) baseVersions.set(member.imageId, member)
    if (!loaded || (base.versionGeneration
      && loaded.generation !== base.versionGeneration)) {
      return { ...base, versions: [...baseVersions.values()] }
    }
    const versions = new Map(loaded.versions.map((version) => [version.imageId, version]))
    for (const version of baseVersions.values()) versions.set(version.imageId, version)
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

  const toggleSelection = React.useCallback((
    imageId: string,
    checked: boolean,
    selectRange = false,
  ) => {
    const visibleImageIds = visibleAssets.map((asset) => asset.currentImageId)
    const anchorIndex = selectionAnchorImageId.current
      ? visibleImageIds.indexOf(selectionAnchorImageId.current)
      : -1
    const targetIndex = visibleImageIds.indexOf(imageId)
    const hasRange = selectRange && anchorIndex >= 0 && targetIndex >= 0
    const affectedImageIds = hasRange
      ? visibleImageIds.slice(
          Math.min(anchorIndex, targetIndex),
          Math.max(anchorIndex, targetIndex) + 1,
        )
      : [imageId]
    const additions = checked
      ? affectedImageIds.filter((candidate) => !selectedImageIds.has(candidate))
      : []
    if (selectedImageIds.size + additions.length > 50) {
      notify("单次批量操作最多选择 50 张图片，已保留前 50 张", "warning")
    }
    setSelectedImageIds((current) => {
      const next = new Set(current)
      for (const affectedImageId of affectedImageIds) {
        if (checked) {
          if (next.size >= 50) break
          next.add(affectedImageId)
        } else {
          next.delete(affectedImageId)
        }
      }
      return next
    })
    if (!hasRange) selectionAnchorImageId.current = imageId
  }, [notify, selectedImageIds, visibleAssets])

  const selectVisibleAssets = React.useCallback((checked: boolean) => {
    const visibleImageIds = visibleAssets.map((asset) => asset.currentImageId)
    if (checked) {
      const additions = visibleImageIds.filter((imageId) => !selectedImageIds.has(imageId))
      if (selectedImageIds.size + additions.length > 50) {
        notify("单次批量操作最多选择 50 张图片，已保留前 50 张", "warning")
      }
    }
    setSelectedImageIds((current) => {
      const next = new Set(current)
      for (const imageId of visibleImageIds) {
        if (checked) {
          if (next.size >= 50) break
          next.add(imageId)
        } else {
          next.delete(imageId)
        }
      }
      return next
    })
    selectionAnchorImageId.current = checked ? visibleImageIds[0] ?? null : null
  }, [notify, selectedImageIds, visibleAssets])

  const clearSelection = React.useCallback(() => {
    selectionAnchorImageId.current = null
    setSelectedImageIds(new Set())
  }, [])

  const setCurrentVersion = React.useCallback(async (asset: GalleryAsset, imageId: string) => {
    if (!projectId || activeProjectId.current !== projectId || imageId === asset.currentImageId) {
      return false
    }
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
      if (selectionAnchorImageId.current === asset.currentImageId) {
        selectionAnchorImageId.current = null
      }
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
  }, [adapter, loadAssetVersions, loadPage, notify, projectId, setState])

  return {
    clearSelection,
    ...imageDetails,
    enabledTypes,
    error,
    hasMoreAssets,
    hasMoreVersions: lightboxAssetId
      ? versionPages.get(lightboxAssetId)?.nextOffset !== null
        && versionPages.get(lightboxAssetId)?.nextOffset !== undefined
      : false,
    lightboxAsset,
    lightboxVersionError: lightboxAssetId ? versionPages.get(lightboxAssetId)?.error ?? "" : "",
    lightboxVersionsLoading: lightboxAssetId
      ? versionPages.get(lightboxAssetId)?.loading ?? false
      : false,
    loading,
    loadingMore,
    loadMoreAssets,
    loadMoreVersions: () => {
      if (!lightboxAssetId) return Promise.resolve()
      const page = versionPages.get(lightboxAssetId)
      return page?.nextOffset === null || page?.loading
        ? Promise.resolve()
        : loadAssetVersions(lightboxAssetId, page?.nextOffset ?? 0)
    },
    matchingAssetCount,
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
    selectVisibleAssets,
    setCurrentVersion,
    setLightboxOpen: (next: boolean) => {
      if (!next) {
        setLightboxAssetId(null)
      }
    },
    setQuery,
    state,
    toggleSelection,
    toggleType,
    updatingImageId,
    visibleAssets,
  }
}
