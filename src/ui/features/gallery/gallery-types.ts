export type GalleryAssetType = "characters" | "creatures" | "extras" | "scenes" | "props"
export type GalleryBackend = "builtin" | "api" | "imported" | "other"
export type GalleryPromptSource = "exact" | "reconstructed" | "unavailable"
export type GalleryReviewStatus = "current" | "pending" | "history"
export type GalleryIntegrityStatus = "available" | "missing" | "corrupt"
export type GalleryLineageStatus =
  | "root"
  | "ok"
  | "missing_parent"
  | "parent_asset_mismatch"
  | "cycle"
  | "ancestor_invalid"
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
  readonly integrityStatus: GalleryIntegrityStatus
  readonly lineageStatus: GalleryLineageStatus
  readonly outputPurpose: string
  readonly derivationPresetId: string | null
  readonly derivationPresetVersion: number | null
  readonly derivationTitle: string | null
}

export type GalleryAsset = {
  readonly assetId: string
  readonly assetName: string
  readonly assetType: GalleryAssetType
  readonly currentImageId: string
  readonly pendingReviewCount: number
  readonly versionCount: number
  readonly versionGeneration: string | null
  readonly derivationMembers: readonly GalleryVersion[]
  readonly versions: readonly GalleryVersion[]
}

export type GalleryState = {
  readonly version: 1
  readonly projectId: string
  readonly assets: readonly GalleryAsset[]
}

export type GalleryImageDetail = {
  readonly version: 1 | 2
  readonly projectId: string
  readonly imageId: string
  readonly prompt: string
  readonly promptSource: GalleryPromptSource
  readonly promptAvailable: boolean
  readonly revisionInstruction: string | null
  readonly promptLineage: {
    readonly basePrompt: string
    readonly submittedPrompt: string
    readonly usedPrompt: string
    readonly source: "historical_prompt" | "reconstructed_from_image"
    readonly diff: string
    readonly referenceImageIds: readonly string[]
  } | null
}

export type GalleryVersionPage = {
  readonly version: 2
  readonly projectId: string
  readonly assetId: string
  readonly generation: string
  readonly asset: GalleryAsset
  readonly versions: readonly GalleryVersion[]
  readonly page: GalleryPage["page"]
}

export type GalleryRevisionReceipt = {
  readonly version: 1 | 2
  readonly projectId: string
  readonly batchId: string
  readonly status: "queued" | "ready" | "preparing"
  readonly imageIds: readonly string[]
  readonly concurrency: number
  readonly mode?: "prompt_redraw"
}

export type GalleryRevisionReference = {
  readonly referenceId: string
  readonly sourceName: string
  readonly size: number
  readonly sha256: string
  readonly createdAt: string
}

export type GalleryPoolConfig = {
  readonly version: 1
  readonly configured: number
  readonly effective: number
}

export type GalleryDerivationPreset = {
  readonly id: string
  readonly version: number
  readonly title: string
  readonly assetType: GalleryAssetType
  readonly sourcePurpose: string
  readonly outputPurpose: string
  readonly description: string
}

export type GalleryDerivationReceipt = {
  readonly version: 1
  readonly projectId: string
  readonly batchId: string
  readonly status: "queued"
  readonly imageIds: readonly string[]
  readonly preset: GalleryDerivationPreset
  readonly sourceImageIds: readonly string[]
}

export type GalleryPage = {
  readonly version: 2
  readonly projectId: string
  readonly generation: string
  readonly assets: readonly GalleryAsset[]
  readonly page: {
    readonly offset: number
    readonly limit: number
    readonly total: number
    readonly nextOffset: number | null
  }
}

export type GalleryRevisionBatchStatus = {
  readonly version: 1
  readonly projectId: string
  readonly batchId: string
  readonly kind: "revision" | "prompt_redraw" | "derivation"
  readonly status: "queued" | "preparing" | "waiting_idle" | "dispatched" | "active" | "review" | "failed"
  readonly reason:
    | "queued"
    | "prompt_preparing"
    | "project_task_active"
    | "pipeline_locked"
    | "earlier_batch_pending"
    | "dispatch_backoff"
    | "dispatch_in_flight"
    | "manual_handoff"
    | "worker_active"
    | "worker_recovery_required"
    | "pending_review"
    | "terminal_failed"
    | "dispatch_retry_exhausted"
  readonly message: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly nextRetryAt: string | null
  readonly dispatchAttempts: number
  readonly canDispatch: boolean
  readonly canRedispatch: boolean
  readonly canRetryPreparation: boolean
  readonly preparationFailed: number
  readonly concurrency: {
    readonly configured: number
    readonly effective: number
  }
  readonly pending: number
  readonly active: number
  readonly completed: number
  readonly failed: number
  readonly total: number
}

export type GalleryRevisionBatchList = {
  readonly version: 1
  readonly projectId: string
  readonly batches: readonly GalleryRevisionBatchStatus[]
}

export type GalleryAdapterLike = {
  imageUrl(input: { projectId: string; imageId: string }): string
  thumbnailUrl(input: { projectId: string; imageId: string }): string
  getState(input: { projectId: string }): Promise<GalleryState>
  listPage(input: {
    projectId: string
    types: GalleryAssetType[]
    query: string
    limit: number
    offset: number
    refresh?: boolean
    expectedGeneration?: string | null
  }): Promise<GalleryPage>
  listVersions(input: {
    projectId: string
    assetId: string
    limit: number
    offset: number
    expectedGeneration?: string | null
  }): Promise<GalleryVersionPage>
  getImageDetail(input: { projectId: string; imageId: string }): Promise<GalleryImageDetail>
  listDerivationPresets(input: {
    projectId: string
  }): Promise<{ version: 1; presets: readonly GalleryDerivationPreset[] }>
  createDerivation(input: {
    projectId: string
    imageIds: string[]
    presetId: string
  }): Promise<GalleryDerivationReceipt>
  setCurrent(input: { projectId: string; imageId: string }): Promise<unknown>
  createRevision(input: {
    projectId: string
    imageIds: string[]
    instruction: string
    mode?: "image_edit" | "prompt_redraw"
    referenceIds?: string[]
  }): Promise<GalleryRevisionReceipt>
  uploadRevisionReference(input: {
    projectId: string
    file: File
  }): Promise<GalleryRevisionReference>
  revisionReferenceContentUrl(input: { projectId: string; referenceId: string }): string
  getGalleryPoolConfig(input: { projectId: string }): Promise<GalleryPoolConfig>
  updateGalleryPoolConfig(input: {
    projectId: string
    concurrency: number
  }): Promise<GalleryPoolConfig>
  listRevisionBatches(input: { projectId: string }): Promise<GalleryRevisionBatchList>
  getRevisionBatch(input: {
    projectId: string
    batchId: string
  }): Promise<GalleryRevisionBatchStatus>
  redispatchRevision(input: {
    projectId: string
    batchId: string
  }): Promise<GalleryRevisionBatchStatus>
  recoverRevision(input: {
    projectId: string
    batchId: string
  }): Promise<GalleryRevisionBatchStatus>
  retryRevisionPreparation(input: {
    projectId: string
    batchId: string
  }): Promise<{ version: 1; projectId: string; batchId: string; restarted: number }>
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
