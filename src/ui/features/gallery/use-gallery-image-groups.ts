import * as React from "react"

import type {
  GalleryAdapterLike,
  GalleryImageGroupDetail,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"

type SharedRef<T> = { current: T }

export type ImageGroupState = {
  groups: readonly GalleryImageGroupDetail[]
  detail: GalleryImageGroupDetail | null
  loading: boolean
  error: string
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

  React.useEffect(() => {
    requests.current.clear()
    setStates(new Map())
  }, [invalidationVersion, open, projectId])

  const loadImageGroup = React.useCallback(async (assetId: string, force = false) => {
    if (!projectId || activeProjectId.current !== projectId) return
    const existing = states.get(assetId)
    if (!force && (existing?.loading || existing?.detail)) return
    const requestProjectId = projectId
    const requestContext = contextVersion.current
    const request = (requests.current.get(assetId) ?? 0) + 1
    requests.current.set(assetId, request)
    setStates((current) => new Map(current).set(assetId, {
      groups: current.get(assetId)?.groups ?? [],
      detail: current.get(assetId)?.detail ?? null,
      loading: true,
      error: "",
    }))
    try {
      const list = await adapter.listImageGroups({ projectId, assetId })
      const primary = list.groups.find((group) => group.groupType === "primary") ?? list.groups[0]
      if (!primary) throw new Error("视觉资产缺少主图组")
      const groups = await Promise.all(list.groups.map((group) => adapter.getImageGroup({ projectId, groupId: group.groupId })))
      const detail = groups.find((group) => group.groupId === primary.groupId)!
      if (detail.assetId !== assetId
        || detail.groupId !== primary.groupId
        || detail.currentVersionId !== primary.currentVersionId) {
        throw new Error("主图组列表与详情不一致")
      }
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId
        || requests.current.get(assetId) !== request) return
      setStates((current) => new Map(current).set(assetId, {
        groups,
        detail,
        loading: false,
        error: "",
      }))
    } catch (groupError) {
      if (requestContext !== contextVersion.current
        || activeProjectId.current !== requestProjectId
        || requests.current.get(assetId) !== request) return
      setStates((current) => new Map(current).set(assetId, {
        groups: current.get(assetId)?.groups ?? [],
        detail: current.get(assetId)?.detail ?? null,
        loading: false,
        error: safeMessage(groupError, "主图组读取失败"),
      }))
    }
  }, [activeProjectId, adapter, contextVersion, projectId, states])

  return { imageGroupStates: states, loadImageGroup }
}
