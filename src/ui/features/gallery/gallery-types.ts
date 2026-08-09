export type GalleryAssetType = "characters" | "creatures" | "extras" | "scenes" | "props"
export type GalleryBackend = "builtin" | "api" | "imported" | "other"
export type GalleryPromptSource = "exact" | "reconstructed" | "unavailable"
export type GalleryReviewStatus = "current" | "pending" | "history"
export type GalleryTone = "good" | "warning" | "error"

export type GalleryVersion = {
  readonly imageId: string
  readonly parentImageId: string | null
  readonly createdAt: string
  readonly backend: GalleryBackend
  readonly promptSource: GalleryPromptSource
  readonly promptAvailable: boolean
  readonly promptPreview: string | null
  readonly revisionInstruction: string | null
  readonly reviewStatus: GalleryReviewStatus
  readonly width: number | null
  readonly height: number | null
}

export type GalleryAsset = {
  readonly assetId: string
  readonly assetName: string
  readonly assetType: GalleryAssetType
  readonly currentImageId: string
  readonly pendingReviewCount: number
  readonly versions: readonly GalleryVersion[]
}

export type GalleryState = {
  readonly version: 1
  readonly projectId: string
  readonly assets: readonly GalleryAsset[]
}

export type GalleryImageDetail = {
  readonly version: 1
  readonly projectId: string
  readonly imageId: string
  readonly prompt: string
  readonly promptSource: GalleryPromptSource
  readonly promptAvailable: boolean
}

export type GalleryRevisionReceipt = {
  readonly version: 1
  readonly projectId: string
  readonly batchId: string
  readonly status: "queued" | "ready"
  readonly imageIds: readonly string[]
}

export type GalleryAdapterLike = {
  imageUrl(input: { projectId: string; imageId: string }): string
  getState(input: { projectId: string }): Promise<GalleryState>
  getImageDetail(input: { projectId: string; imageId: string }): Promise<GalleryImageDetail>
  setCurrent(input: { projectId: string; imageId: string }): Promise<unknown>
  createRevision(input: {
    projectId: string
    imageIds: string[]
    instruction: string
  }): Promise<GalleryRevisionReceipt>
  prepareRevision(input: {
    projectId: string
    batchId: string
  }): Promise<
    | { available: false; prepared: false }
    | {
      available: true
      prepared: true
      projectId: string
      batchId: string
      copied: true
      codexOpened: boolean
      sessionDispatched: boolean
      dispatchMode: "codex-desktop-task" | "clipboard-fallback"
    }
  >
}

export type GalleryNotify = (message: string, tone?: GalleryTone) => void

export const currentVersionOf = (asset: GalleryAsset) =>
  asset.versions.find((version) => version.imageId === asset.currentImageId) ?? asset.versions[0]!
