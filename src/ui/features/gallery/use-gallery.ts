import * as React from "react"

import { ALL_GALLERY_ASSET_TYPES } from "@/features/gallery/gallery-constants"
import { updateGallerySelection } from "@/features/gallery/gallery-selection.mjs"
import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryAssetType,
  GalleryNotify,
} from "@/features/gallery/gallery-types"
import { useGalleryAssetPages } from "@/features/gallery/use-gallery-asset-pages"
import { useGalleryImageDetails } from "@/features/gallery/use-gallery-image-details"
import { useGalleryImageGroups } from "@/features/gallery/use-gallery-image-groups"
import {
  type VersionPageState,
  useGalleryVersionPages,
} from "@/features/gallery/use-gallery-version-pages"
import { safeMessage } from "@/lib/error-message"
import { createGalleryRequestId } from "@/services/gallery-request-id.mjs"

export function useGallery({
  adapter,
  notify,
  open,
  projectId,
  autoLoad = true,
}: {
  adapter: Pick<GalleryAdapterLike, "getImageDetail" | "listImageGroupHistory" | "listImageGroups" | "listPage" | "listVersions" | "setCurrent">
  notify: GalleryNotify
  open: boolean
  projectId: string | null
  autoLoad?: boolean
}) {
  const [query, setQuery] = React.useState("")
  const [enabledTypes, setEnabledTypes] = React.useState<ReadonlySet<GalleryAssetType>>(
    () => new Set(ALL_GALLERY_ASSET_TYPES),
  )
  const [selectedImageIds, setSelectedImageIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [lightboxAssetId, setLightboxAssetId] = React.useState<string | null>(null)
  const [lightboxInitialImageId, setLightboxInitialImageId] = React.useState<string | null>(null)
  const [updatingImageId, setUpdatingImageId] = React.useState<string | null>(null)
  const [invalidationVersion, setInvalidationVersion] = React.useState(0)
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
    setLightboxInitialImageId(null)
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
  })
  const imageDetails = useGalleryImageDetails({
    activeProjectId,
    adapter,
    contextVersion,
    invalidationVersion,
    open,
    projectId,
  })
  const {
    imageGroupStates,
    loadImageGroup,
    loadImageGroupHistory,
    markImageGroupHistoriesStale,
  } = useGalleryImageGroups({
    activeProjectId,
    adapter,
    contextVersion,
    invalidationVersion,
    open,
    projectId,
  })
  const loadAssetVersions = useGalleryVersionPages({
    activeProjectId,
    adapter,
    contextVersion,
    knownAssets,
    open,
    projectId,
    setState,
    setVersionPages,
    versionPagesRef,
    versionRequests,
  })

  const lightboxAsset = React.useMemo(() => {
    if (!lightboxAssetId) return null
    const base = knownAssets.current.get(lightboxAssetId)
      ?? imageGroupStates.get(lightboxAssetId)?.asset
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
  }, [imageGroupStates, lightboxAssetId, state?.assets, versionPages])
  const selectedAssets = React.useMemo(() => {
    const byImageId = new Map(
      [...knownAssets.current.values()].map((asset) => [asset.currentImageId, asset]),
    )
    return [...selectedImageIds].flatMap((imageId) => {
      const asset = byImageId.get(imageId)
      return asset ? [asset] : []
    })
  }, [selectedImageIds, state?.assets])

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
    setSelectedImageIds((current) => (
      updateGallerySelection(current, affectedImageIds, checked)
    ))
    if (!hasRange) selectionAnchorImageId.current = imageId
  }, [visibleAssets])

  const toggleSelections = React.useCallback((imageIds: readonly string[], checked: boolean) => {
    setSelectedImageIds((current) => updateGallerySelection(current, imageIds, checked))
  }, [])

  const selectVisibleAssets = React.useCallback((checked: boolean) => {
    const visibleImageIds = visibleAssets.map((asset) => asset.currentImageId)
    setSelectedImageIds((current) => (
      updateGallerySelection(current, visibleImageIds, checked)
    ))
    selectionAnchorImageId.current = checked ? visibleImageIds[0] ?? null : null
  }, [visibleAssets])

  const clearSelection = React.useCallback(() => {
    selectionAnchorImageId.current = null
    setSelectedImageIds(new Set())
  }, [])

  const invalidateMutationState = React.useCallback(() => {
    // Advance the shared context synchronously so every response that started
    // before the committed mutation is rejected, even before React effects run.
    contextVersion.current += 1
    knownAssets.current.clear()
    versionRequests.current.clear()
    selectionAnchorImageId.current = null
    setSelectedImageIds(new Set())
    setLightboxAssetId(null)
    setLightboxInitialImageId(null)
    setUpdatingImageId(null)
    setVersionPages(new Map())
    setState(null)
    setInvalidationVersion((value) => value + 1)
  }, [setState])

  const showOnlyType = React.useCallback((assetType: GalleryAssetType) => {
    setQuery("")
    setEnabledTypes(new Set([assetType]))
  }, [])

  const showAllTypes = React.useCallback(() => {
    setQuery("")
    setEnabledTypes(new Set(ALL_GALLERY_ASSET_TYPES))
  }, [])

  const selectImages = React.useCallback((imageIds: readonly string[]) => {
    selectionAnchorImageId.current = imageIds[0] ?? null
    setSelectedImageIds(new Set(imageIds))
  }, [])

  const setCurrentVersion = React.useCallback(async (asset: GalleryAsset, imageId: string) => {
    if (!projectId || activeProjectId.current !== projectId || imageId === asset.currentImageId) {
      return false
    }
    const requestProjectId = projectId
    const requestContext = contextVersion.current
    const requestId = createGalleryRequestId()
    setUpdatingImageId(imageId)
    try {
      const receipt = await adapter.setCurrent({ projectId, imageId, requestId })
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId) return false
      // Reload authoritative group selections: a product adoption does not change the style main image.
      if (receipt.imageId !== imageId) throw new Error("采用回执与选定版本不一致")
      setSelectedImageIds((current) => {
        if (!current.has(asset.currentImageId)) return current
        const next = new Set(current)
        next.delete(asset.currentImageId)
        next.add(receipt.currentImageId)
        if (selectionAnchorImageId.current === asset.currentImageId) {
          selectionAnchorImageId.current = receipt.currentImageId
        }
        return next
      })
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
        loadImageGroup(asset.assetId, true),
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
  }, [adapter, loadAssetVersions, loadImageGroup, loadPage, notify, projectId, setState])

  const lightboxImageGroup = lightboxAssetId
    ? imageGroupStates.get(lightboxAssetId) ?? null
    : null

  React.useEffect(() => {
    if (lightboxAssetId) void loadImageGroup(lightboxAssetId, true)
  }, [lightboxAssetId])

  return {
    ensureAsset: async (assetId: string) => {
      const asset = knownAssets.current.get(assetId) ?? await loadAssetVersions(assetId)
      if (!asset) throw new Error("造型图片读取失败，请刷新重试")
      return asset
    },
    clearSelection,
    ...imageDetails,
    enabledTypes,
    error,
    hasMoreAssets,
    lightboxAsset,
    lightboxAssetId,
    lightboxInitialImageId,
    lightboxPrimaryGroup: lightboxImageGroup?.groups.find((group) => group.groupType === "primary")
      ?? lightboxImageGroup?.groups[0]
      ?? null,
    lightboxGroups: lightboxImageGroup?.groups ?? [],
    lightboxGroupDetailErrors: lightboxImageGroup?.detailErrors ?? new Map(),
    lightboxGroupDetailLoadingIds: lightboxImageGroup?.detailLoadingIds ?? new Set(),
    lightboxGroupHistories: lightboxImageGroup?.histories ?? new Map(),
    lightboxImageGroupError: lightboxImageGroup?.error ?? "",
    lightboxImageGroupLoading: lightboxImageGroup?.loading ?? false,
    loading,
    loadingMore,
    loadMoreAssets,
    invalidateMutationState,
    markImageGroupHistoriesStale,
    loadLightboxGroupDetail: (groupId: string) => lightboxAssetId
      ? loadImageGroupHistory(lightboxAssetId, groupId)
      : Promise.resolve(),
    loadMoreLightboxGroupHistory: (groupId: string) => {
      if (!lightboxAssetId) return Promise.resolve()
      const history = lightboxImageGroup?.histories.get(groupId)
      return history?.nextOffset === null || history?.loading || history?.stale
        ? Promise.resolve()
        : loadImageGroupHistory(lightboxAssetId, groupId, history?.nextOffset ?? 0)
    },
    refreshLightboxGroupHistory: (groupId: string) => lightboxAssetId
      ? loadImageGroupHistory(lightboxAssetId, groupId, 0, true)
      : Promise.resolve(),
    matchingAssetCount,
    openLightbox: (assetId: string, imageId: string | null) => {
      setLightboxAssetId(assetId)
      setLightboxInitialImageId(imageId)
    },
    projectId,
    query,
    refresh,
    retryLightboxImageGroup: () => lightboxAssetId
      ? loadImageGroup(lightboxAssetId, true)
      : Promise.resolve(),
    refreshing,
    selectedAssets,
    selectedImageIds,
    selectImages,
    selectVisibleAssets,
    setCurrentVersion,
    setLightboxOpen: (next: boolean) => {
      if (!next) {
        setLightboxAssetId(null)
        setLightboxInitialImageId(null)
      }
    },
    setQuery,
    showAllTypes,
    showOnlyType,
    state,
    toggleSelection,
    toggleSelections,
    updatingImageId,
    visibleAssets,
  }
}
