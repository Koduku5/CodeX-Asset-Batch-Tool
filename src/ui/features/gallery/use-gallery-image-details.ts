import * as React from "react"

import type {
  GalleryAdapterLike,
  GalleryImageDetail,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"

type SharedRef<T> = { current: T }

export function useGalleryImageDetails({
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
  const [detailsByImageId, setDetailsByImageId] = React.useState<
    ReadonlyMap<string, GalleryImageDetail>
  >(() => new Map())
  const [detailLoadingIds, setDetailLoadingIds] = React.useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [detailErrors, setDetailErrors] = React.useState<ReadonlyMap<string, string>>(
    () => new Map(),
  )
  const detailCache = React.useRef(new Map<string, GalleryImageDetail>())
  const detailRequests = React.useRef(new Map<string, Promise<GalleryImageDetail | null>>())

  React.useEffect(() => {
    detailCache.current.clear()
    detailRequests.current.clear()
    setDetailsByImageId(new Map())
    setDetailLoadingIds(new Set())
    setDetailErrors(new Map())
  }, [invalidationVersion, open, projectId])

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
        if (detailRequests.current.get(imageId) === request) {
          detailRequests.current.delete(imageId)
        }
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
  }, [activeProjectId, adapter, contextVersion, projectId])

  return {
    detailErrors,
    detailLoadingIds,
    detailsByImageId,
    loadImageDetail,
  }
}
