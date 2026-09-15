import * as React from "react"

import type {
  GalleryAdapterLike,
  GalleryImageDetail,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import { createSharedGalleryReadPool } from "@/services/gallery-read-lifecycle.mjs"

type SharedRef<T> = { current: T }
type DetailConsumer = {
  promise: Promise<GalleryImageDetail | null>
  release: () => void
}

const detailPools = new WeakMap<object, ReturnType<typeof createSharedGalleryReadPool>>()
const detailPoolFor = (adapter: object) => {
  const existing = detailPools.get(adapter)
  if (existing) return existing
  const created = createSharedGalleryReadPool()
  detailPools.set(adapter, created)
  return created
}

export function useGalleryImageDetails({
  activeProjectId,
  adapter,
  contextVersion,
  invalidationVersion,
  open,
  projectId,
}: {
  activeProjectId: SharedRef<string | null>
  adapter: Pick<GalleryAdapterLike, "getImageDetail">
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
  const detailRequests = React.useRef(new Map<string, DetailConsumer>())
  const requestSession = React.useRef(0)
  const activeSessionKey = React.useRef("")
  activeSessionKey.current = `${open}\0${projectId ?? ""}\0${invalidationVersion}`

  React.useLayoutEffect(() => {
    requestSession.current += 1
    for (const consumer of detailRequests.current.values()) consumer.release()
    detailCache.current.clear()
    detailRequests.current.clear()
    setDetailsByImageId(new Map())
    setDetailLoadingIds(new Set())
    setDetailErrors(new Map())
  }, [invalidationVersion, open, projectId])

  const loadImageDetail = React.useCallback((imageId: string) => {
    if (!open || !projectId || activeProjectId.current !== projectId) return Promise.resolve(null)
    const requestProjectId = projectId
    const requestSessionKey = activeSessionKey.current
    const cached = detailCache.current.get(imageId)
    if (cached) return Promise.resolve(cached)
    const pending = detailRequests.current.get(imageId)
    if (pending) return pending.promise
    const requestContext = contextVersion.current
    const session = requestSession.current
    setDetailLoadingIds((current) => new Set(current).add(imageId))
    setDetailErrors((current) => {
      const next = new Map(current)
      next.delete(imageId)
      return next
    })
    const shared = detailPoolFor(adapter).acquire(
      `${projectId}\0${imageId}`,
      (signal: AbortSignal) => adapter.getImageDetail({ projectId, imageId, signal }),
    )
    const request = (shared.promise as Promise<GalleryImageDetail>)
      .then((detail) => {
        if (session !== requestSession.current
          || requestSessionKey !== activeSessionKey.current
          || requestContext !== contextVersion.current
          || activeProjectId.current !== requestProjectId) return null
        detailCache.current.set(imageId, detail)
        setDetailsByImageId(new Map(detailCache.current))
        return detail
      })
      .catch((detailError) => {
        if (session === requestSession.current
          && requestSessionKey === activeSessionKey.current
          && requestContext === contextVersion.current
          && activeProjectId.current === requestProjectId) {
          setDetailErrors((current) => new Map(current).set(
            imageId,
            safeMessage(detailError, "提示词读取失败"),
          ))
        }
        return null
      })
      .finally(() => {
        const consumer = detailRequests.current.get(imageId)
        if (consumer?.promise === request) {
          detailRequests.current.delete(imageId)
          consumer.release()
        }
        if (session === requestSession.current
          && requestSessionKey === activeSessionKey.current
          && requestContext === contextVersion.current
          && activeProjectId.current === requestProjectId) {
          setDetailLoadingIds((current) => {
            const next = new Set(current)
            next.delete(imageId)
            return next
          })
        }
      })
    detailRequests.current.set(imageId, { promise: request, release: shared.release })
    return request
  }, [activeProjectId, adapter, contextVersion, open, projectId])

  return {
    detailErrors,
    detailLoadingIds,
    detailsByImageId,
    loadImageDetail,
  }
}
