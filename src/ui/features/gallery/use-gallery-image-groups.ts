import * as React from "react"

import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryImageGroupDetail,
  GalleryImageGroupSummary,
  GalleryImageGroupVersion,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"

type SharedRef<T> = { current: T }

export type ImageGroupHistoryState = {
  versions: readonly GalleryImageGroupVersion[]
  total: number
  nextOffset: number | null
  generation: string | null
  loading: boolean
  stale: boolean
  error: string
}

export type ImageGroupState = {
  groups: readonly (GalleryImageGroupSummary | GalleryImageGroupDetail)[]
  asset: GalleryAsset | null
  loading: boolean
  error: string
  histories: ReadonlyMap<string, ImageGroupHistoryState>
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

const loadingIds = (histories: ReadonlyMap<string, ImageGroupHistoryState>) => new Set(
  [...histories].filter(([, history]) => history.loading).map(([groupId]) => groupId),
)

const historyErrors = (histories: ReadonlyMap<string, ImageGroupHistoryState>) => new Map(
  [...histories].flatMap(([groupId, history]) => history.error ? [[groupId, history.error] as const] : []),
)

export function useGalleryImageGroups({
  activeProjectId,
  adapter,
  contextVersion,
  invalidationVersion,
  open,
  projectId,
}: {
  activeProjectId: SharedRef<string | null>
  adapter: Pick<GalleryAdapterLike, "listImageGroups" | "listImageGroupHistory">
  contextVersion: SharedRef<number>
  invalidationVersion: number
  open: boolean
  projectId: string | null
}) {
  const [states, setStates] = React.useState<ReadonlyMap<string, ImageGroupState>>(
    () => new Map(),
  )
  const requests = React.useRef(new Map<string, number>())
  const historyRequests = React.useRef(new Map<string, number>())
  const [readScope] = React.useState(createGalleryReadScope)
  const activeSessionKey = React.useRef("")
  activeSessionKey.current = `${open}\0${projectId ?? ""}\0${invalidationVersion}`

  React.useLayoutEffect(() => {
    readScope.cancelAll()
    requests.current.clear()
    historyRequests.current.clear()
    setStates(new Map())
  }, [invalidationVersion, open, projectId, readScope])

  const loadImageGroup = React.useCallback(async (assetId: string, force = false) => {
    if (!open || !projectId || activeProjectId.current !== projectId) return
    const existing = states.get(assetId)
    if (!force && (existing?.loading || existing?.asset)) return
    const requestProjectId = projectId
    const requestContext = contextVersion.current
    const requestSessionKey = activeSessionKey.current
    const request = (requests.current.get(assetId) ?? 0) + 1
    requests.current.set(assetId, request)
    const read = readScope.start(`groups:${assetId}`)
    setStates((current) => new Map(current).set(assetId, {
      groups: current.get(assetId)?.groups ?? [],
      asset: current.get(assetId)?.asset ?? null,
      loading: true,
      error: "",
      histories: current.get(assetId)?.histories ?? new Map(),
      detailLoadingIds: current.get(assetId)?.detailLoadingIds ?? new Set(),
      detailErrors: current.get(assetId)?.detailErrors ?? new Map(),
    }))
    try {
      const list = await adapter.listImageGroups({ projectId, assetId, signal: read.signal })
      const primary = list.groups.find((group) => group.groupType === "primary") ?? list.groups[0]
      if (!primary) throw new Error("视觉资产缺少主图组")
      if (requestContext !== contextVersion.current
        || requestSessionKey !== activeSessionKey.current
        || activeProjectId.current !== requestProjectId
        || requests.current.get(assetId) !== request) return
      setStates((current) => new Map(current).set(assetId, {
        groups: list.groups,
        asset: assetFromGroups(list.groups),
        loading: false,
        error: "",
        histories: new Map(),
        detailLoadingIds: new Set(),
        detailErrors: new Map(),
      }))
    } catch (groupError) {
      if (requestContext !== contextVersion.current
        || requestSessionKey !== activeSessionKey.current
        || activeProjectId.current !== requestProjectId
        || requests.current.get(assetId) !== request) return
      setStates((current) => new Map(current).set(assetId, {
        groups: current.get(assetId)?.groups ?? [],
        asset: current.get(assetId)?.asset ?? null,
        loading: false,
        error: safeMessage(groupError, "主图组读取失败"),
        histories: current.get(assetId)?.histories ?? new Map(),
        detailLoadingIds: current.get(assetId)?.detailLoadingIds ?? new Set(),
        detailErrors: current.get(assetId)?.detailErrors ?? new Map(),
      }))
    } finally {
      read.finish()
    }
  }, [activeProjectId, adapter, contextVersion, open, projectId, readScope, states])

  const loadImageGroupHistory = React.useCallback(async (
    assetId: string,
    groupId: string,
    offset = 0,
    force = false,
  ) => {
    if (!open || !projectId || activeProjectId.current !== projectId) return
    const existing = states.get(assetId)
    const history = existing?.histories.get(groupId)
    if (!force && (history?.loading || (offset === 0 && history?.generation))) return
    const summary = existing?.groups.find((group) => group.groupId === groupId)
    if (!summary) return
    const summaryHistoryTotal = "historyVersionCount" in summary
      ? summary.historyVersionCount
      : summary.historyVersions.length
    const expectedGeneration = offset > 0 ? history?.generation ?? null : null
    if (offset > 0 && !expectedGeneration) return
    const requestProjectId = projectId
    const requestContext = contextVersion.current
    const requestSessionKey = activeSessionKey.current
    const request = (historyRequests.current.get(groupId) ?? 0) + 1
    historyRequests.current.set(groupId, request)
    const read = readScope.start(`history:${groupId}`)
    setStates((current) => {
      const state = current.get(assetId)
      if (!state) return current
      const histories = new Map(state.histories).set(groupId, {
        versions: offset ? state.histories.get(groupId)?.versions ?? [] : [],
        total: state.histories.get(groupId)?.total ?? summaryHistoryTotal,
        nextOffset: state.histories.get(groupId)?.nextOffset ?? null,
        generation: state.histories.get(groupId)?.generation ?? null,
        loading: true,
        stale: false,
        error: "",
      })
      return new Map(current).set(assetId, {
        ...state,
        histories,
        detailLoadingIds: loadingIds(histories),
        detailErrors: historyErrors(histories),
      })
    })
    try {
      const page = await adapter.listImageGroupHistory({
        projectId,
        groupId,
        limit: 24,
        offset,
        expectedGeneration,
        signal: read.signal,
      })
      if (page.purpose !== summary.purpose) throw new Error("图片组历史用途与造型不一致")
      if (offset > 0 && page.versions.some((version) => (
        history?.versions.some((existingVersion) => existingVersion.imageId === version.imageId)
      ))) throw new Error("图片组历史分页返回了重复版本")
      if (requestContext !== contextVersion.current
        || requestSessionKey !== activeSessionKey.current
        || activeProjectId.current !== requestProjectId
        || historyRequests.current.get(groupId) !== request) return
      setStates((current) => {
        const state = current.get(assetId)
        const currentSummary = state?.groups.find((group) => group.groupId === groupId)
        if (!state || !currentSummary) return current
        const prior = offset ? state.histories.get(groupId)?.versions ?? [] : []
        const merged = new Map(prior.map((version) => [version.imageId, version]))
        // Keep the current version pinned to the group summary. If another writer changed
        // current while this dialog was open, the old pinned current may now occur in the
        // server's history page; do not render that same image twice or switch automatically.
        for (const version of page.versions) {
          if (version.imageId !== currentSummary.currentVersionId) {
            merged.set(version.imageId, version)
          }
        }
        const histories = new Map(state.histories).set(groupId, {
          versions: [...merged.values()],
          total: page.page.total,
          nextOffset: page.page.nextOffset,
          generation: page.generation,
          loading: false,
          stale: false,
          error: "",
        })
        const detail: GalleryImageGroupDetail = {
          ...currentSummary,
          version: 3,
          projectId: requestProjectId,
          historyVersions: [...merged.values()],
        }
        const groups = state.groups.map((group) => group.groupId === groupId ? detail : group)
        return new Map(current).set(assetId, {
          ...state,
          groups,
          asset: assetFromGroups(groups),
          histories,
          detailLoadingIds: loadingIds(histories),
          detailErrors: historyErrors(histories),
        })
      })
    } catch (groupError) {
      if (requestContext !== contextVersion.current
        || requestSessionKey !== activeSessionKey.current
        || activeProjectId.current !== requestProjectId
        || historyRequests.current.get(groupId) !== request) return
      setStates((current) => {
        const state = current.get(assetId)
        if (!state) return current
        const changed = (groupError as { code?: string })?.code === "GALLERY_IMAGE_GROUP_HISTORY_CHANGED"
        const prior = state.histories.get(groupId)
        const histories = new Map(state.histories).set(groupId, {
          versions: prior?.versions ?? [],
          total: prior?.total ?? summaryHistoryTotal,
          nextOffset: changed ? null : prior?.nextOffset ?? null,
          generation: prior?.generation ?? null,
          loading: false,
          stale: changed,
          error: changed ? "" : safeMessage(groupError, "图片组历史读取失败"),
        })
        return new Map(current).set(assetId, {
          ...state,
          histories,
          detailLoadingIds: loadingIds(histories),
          detailErrors: historyErrors(histories),
        })
      })
    } finally {
      read.finish()
    }
  }, [activeProjectId, adapter, contextVersion, open, projectId, readScope, states])

  const markImageGroupHistoriesStale = React.useCallback(() => {
    for (const groupId of historyRequests.current.keys()) readScope.cancel(`history:${groupId}`)
    for (const groupId of historyRequests.current.keys()) {
      historyRequests.current.set(groupId, (historyRequests.current.get(groupId) ?? 0) + 1)
    }
    setStates((current) => new Map([...current].map(([assetId, state]) => {
      const histories = new Map([...state.histories].map(([groupId, history]) => [groupId, {
        ...history,
        nextOffset: history.generation ? null : history.nextOffset,
        loading: false,
        stale: Boolean(history.generation),
      }] as const))
      return [assetId, {
        ...state,
        histories,
        detailLoadingIds: loadingIds(histories),
        detailErrors: historyErrors(histories),
      }] as const
    })))
  }, [readScope])

  return {
    imageGroupStates: states,
    loadImageGroup,
    loadImageGroupHistory,
    markImageGroupHistoriesStale,
  }
}
