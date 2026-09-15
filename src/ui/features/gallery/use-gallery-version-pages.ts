import * as React from "react"

import type {
  GalleryAdapterLike,
  GalleryAsset,
  GalleryState,
  GalleryVersion,
} from "@/features/gallery/gallery-types"
import { safeMessage } from "@/lib/error-message"
import { createGalleryReadScope } from "@/services/gallery-read-lifecycle.mjs"

type SharedRef<T> = { current: T }

export type VersionPageState = {
  versions: readonly GalleryVersion[]
  total: number
  nextOffset: number | null
  generation: string | null
  loading: boolean
  error: string
}

export function useGalleryVersionPages({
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
}: {
  activeProjectId: SharedRef<string | null>
  adapter: Pick<GalleryAdapterLike, "listVersions">
  contextVersion: SharedRef<number>
  knownAssets: SharedRef<Map<string, GalleryAsset>>
  open: boolean
  projectId: string | null
  setState: React.Dispatch<React.SetStateAction<GalleryState | null>>
  setVersionPages: React.Dispatch<React.SetStateAction<ReadonlyMap<string, VersionPageState>>>
  versionPagesRef: SharedRef<ReadonlyMap<string, VersionPageState>>
  versionRequests: SharedRef<Map<string, number>>
}) {
  const [readScope] = React.useState(createGalleryReadScope)
  const activeSessionKey = React.useRef("")
  activeSessionKey.current = `${open}\0${projectId ?? ""}`
  React.useLayoutEffect(() => {
    readScope.cancelAll()
    return () => readScope.cancelAll()
  }, [open, projectId, readScope])

  const loadAssetVersions = React.useCallback(async (assetId: string, offset = 0) => {
    if (!open || !projectId || activeProjectId.current !== projectId) return
    const requestProjectId = projectId
    const requestSessionKey = activeSessionKey.current
    const requestContext = contextVersion.current
    const requestVersion = (versionRequests.current.get(assetId) ?? 0) + 1
    versionRequests.current.set(assetId, requestVersion)
    const expectedGeneration = offset
      ? versionPagesRef.current.get(assetId)?.generation ?? null
      : knownAssets.current.get(assetId)?.versionGeneration ?? null
    if (offset > 0 && !expectedGeneration) return
    const read = readScope.start(`versions:${assetId}`)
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
        signal: read.signal,
      })
      if (requestContext !== contextVersion.current
        || requestSessionKey !== activeSessionKey.current
        || activeProjectId.current !== requestProjectId
        || versionRequests.current.get(assetId) !== requestVersion) return
      if (expectedGeneration && page.generation !== expectedGeneration) {
        throw Object.assign(new Error("图库版本集已变化"), {
          code: "GALLERY_VERSION_PAGE_CHANGED",
        })
      }
      knownAssets.current.set(assetId, page.asset)
      setState((current) => current ? {
        ...current,
        assets: current.assets.some((asset) => asset.assetId === assetId)
          ? current.assets.map((asset) => asset.assetId === assetId ? page.asset : asset)
          : [...current.assets, page.asset],
      } : { version: 1, projectId: requestProjectId, assets: [page.asset] })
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
      return page.asset
    } catch (versionError) {
      if (requestContext !== contextVersion.current
        || requestSessionKey !== activeSessionKey.current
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
    } finally {
      read.finish()
    }
  }, [
    activeProjectId,
    adapter,
    contextVersion,
    knownAssets,
    open,
    projectId,
    readScope,
    setState,
    setVersionPages,
    versionPagesRef,
    versionRequests,
  ])
  return loadAssetVersions
}
