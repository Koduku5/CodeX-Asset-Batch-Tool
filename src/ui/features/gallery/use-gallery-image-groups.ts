import * as React from "react"

import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryImageGroupDetail,
  GalleryImageGroupSummary,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"

type SharedRef<T> = { current: T }

export type ImageGroupState = {
  groups: readonly (GalleryImageGroupSummary | GalleryImageGroupDetail)[]
  asset: GalleryAsset | null
  loading: boolean
  error: string
  detailLoadingIds: ReadonlySet<string>
  detailErrors: ReadonlyMap<string, string>
}

const assetFromGroups = (
  groups: readonly (GalleryImageGroupSummary | GalleryImageGroupDetail)[],
): GalleryAsset | null => {
  const primary = groups.find((group) => group.groupType === "primary") ?? groups[0]
  if (!primary) return null
  const versions = groups.flatMap((group) => (
    "historyVersions" in group ? [group.currentVersion, ...group.historyVersions] : [group.currentVersion]
  ))
  const byId = new Map(versions.map((version) => [version.imageId, version]))
  const primaryVersion = byId.get(primary.currentVersionId)!
  return {
    assetId: primary.assetId,
    assetName: primary.assetName,
    assetType: primary.assetType,
    storageAssetId: primaryVersion.storageAssetId ?? primary.assetId,
    storageAssetType: primaryVersion.storageAssetType ?? primary.assetType,
    binding: primaryVersion.binding,
    currentImageId: primary.currentVersionId,
    pendingReviewCount: versions.filter((version) => version.reviewStatus === "pending").length,
    versionCount: groups.reduce((total, group) => total + (
      "versionCount" in group ? group.versionCount : 1 + group.historyVersions.length
    ), 0),
    versionGeneration: null,
    derivationMembers: groups.filter((group) => group.groupType === "derived")
      .map((group) => group.currentVersion),
    versions: [...byId.values()],
  }
}

export function useGalleryImageGroups({
  activeProjectId,
  adapter,
  contextVersion,
  invalidationVersion,
  open,
  projectId,
}: {
  activeProjectId: SharedRef<string | null>
  adapter: GalleryAdapterLike
  contextVersion: SharedRef<number>
  invalidationVersion: number
  open: boolean
  projectId: string | null
}) {
  const [states, setStates] = React.useState<ReadonlyMap<string, ImageGroupState>>(
    () => new Map(),
  )
  const requests = React.useRef(new Map<string, number>())
  const detailRequests = React.useRef(new Map<string, number>())

  React.useEffect(() => {
    requests.current.clear()
    detailRequests.current.clear()
    setStates(new Map())
  }, [invalidationVersion, open, projectId])

  const loadImageGroup = React.useCallback(async (assetId: string, force = false) => {
    if (!projectId || activeProjectId.current !== projectId) return
    const existing = states.get(assetId)
    if (!force && (existing?.loading || existing?.asset)) return
    const requestProjectId = projectId
    const requestContext = contextVersion.current
    const request = (requests.current.get(assetId) ?? 0) + 1
    requests.current.set(assetId, request)
    setStates((current) => new Map(current).set(assetId, {
      groups: current.get(assetId)?.groups ?? [],
      asset: current.get(assetId)?.asset ?? null,
      loading: true,
      error: "",
      detailLoadingIds: current.get(assetId)?.detailLoadingIds ?? new Set(),
      detailErrors: current.get(assetId)?.detailErrors ?? new Map(),
    }))
    try {
      const list = await adapter.listImageGroups({ projectId, assetId })
      const primary = list.groups.find((group) => group.groupType === "primary") ?? list.groups[0]
      if (!primary) throw new Error("视觉资产缺少主图组")
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId
        || requests.current.get(assetId) !== request) return
      setStates((current) => new Map(current).set(assetId, {
        groups: list.groups,
        asset: assetFromGroups(list.groups),
        loading: false,
        error: "",
        detailLoadingIds: new Set(),
        detailErrors: new Map(),
      }))
    } catch (groupError) {
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId
        || requests.current.get(assetId) !== request) return
      setStates((current) => new Map(current).set(assetId, {
        groups: current.get(assetId)?.groups ?? [],
        asset: current.get(assetId)?.asset ?? null,
        loading: false,
        error: safeMessage(groupError, "主图组读取失败"),
        detailLoadingIds: current.get(assetId)?.detailLoadingIds ?? new Set(),
        detailErrors: current.get(assetId)?.detailErrors ?? new Map(),
      }))
    }
  }, [activeProjectId, adapter, contextVersion, projectId, states])

  const loadImageGroupDetail = React.useCallback(async (
    assetId: string,
    groupId: string,
    force = false,
  ) => {
    if (!projectId || activeProjectId.current !== projectId) return
    const existing = states.get(assetId)
    if (!force && (existing?.groups.some((group) => (
      group.groupId === groupId && "historyVersions" in group
    )) || existing?.detailLoadingIds.has(groupId))) return
    const requestProjectId = projectId
    const requestContext = contextVersion.current
    const request = (detailRequests.current.get(groupId) ?? 0) + 1
    detailRequests.current.set(groupId, request)
    setStates((current) => {
      const state = current.get(assetId)
      if (!state) return current
      const loading = new Set(state.detailLoadingIds).add(groupId)
      const errors = new Map(state.detailErrors)
      errors.delete(groupId)
      return new Map(current).set(assetId, { ...state, detailLoadingIds: loading, detailErrors: errors })
    })
    try {
      const detail = await adapter.getImageGroup({ projectId, groupId })
      if (detail.assetId !== assetId) throw new Error("图片组详情与造型不一致")
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId
        || detailRequests.current.get(groupId) !== request) return
      setStates((current) => {
        const state = current.get(assetId)
        if (!state) return current
        const groups = state.groups.map((group) => group.groupId === groupId ? detail : group)
        const loading = new Set(state.detailLoadingIds)
        loading.delete(groupId)
        const errors = new Map(state.detailErrors)
        errors.delete(groupId)
        return new Map(current).set(assetId, {
          ...state,
          groups,
          asset: assetFromGroups(groups),
          detailLoadingIds: loading,
          detailErrors: errors,
        })
      })
    } catch (groupError) {
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId
        || detailRequests.current.get(groupId) !== request) return
      setStates((current) => {
        const state = current.get(assetId)
        if (!state) return current
        const loading = new Set(state.detailLoadingIds)
        loading.delete(groupId)
        return new Map(current).set(assetId, {
          ...state,
          detailLoadingIds: loading,
          detailErrors: new Map(state.detailErrors).set(
            groupId,
            safeMessage(groupError, "图片组历史读取失败"),
          ),
        })
      })
    }
  }, [activeProjectId, adapter, contextVersion, projectId, states])

  return { imageGroupStates: states, loadImageGroup, loadImageGroupDetail }
}
