import type { GalleryStyle } from "./gallery-style-types"
export type { GalleryStyle } from "./gallery-style-types"
export type GalleryAssetType = "characters" | "creatures" | "extras" | "scenes" | "props" | "external"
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
export type GalleryOriginKind =
  | "cross_season"
  | "generation"
  | "revision"
  | "prompt_redraw"
  | "derivation"
  | "historical_import"
  | "external_import"
  | "other"

export type GalleryVersion = {
  readonly imageId: string
  readonly parentImageId: string | null
  readonly sourceImageId?: string
  readonly createdAt: string
  readonly backend: GalleryBackend
  readonly originKind: GalleryOriginKind
  readonly sourceName: string | null
  readonly importId: string | null
  readonly storageAssetId: string | null
  readonly storageAssetType: GalleryAssetType | null
  readonly binding: {
    readonly externalAssetKey: string
    readonly boundAt: string
    readonly status: "bound"
  } | null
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

export type GalleryRevisionHistoryItem = {
  readonly imageId: string
  readonly assetId: string
  readonly assetName: string
  readonly assetType: GalleryAssetType
  readonly groupId: string
  readonly currentImageId: string | null
  readonly purpose: string
  readonly purposeTitle: string | null
  readonly revisionNumber: number
  readonly createdAt: string
  readonly parentImageId: string | null
  readonly parentDeleted: boolean
  readonly integrityStatus: GalleryIntegrityStatus
  readonly lineageStatus: string
}

export type GalleryRevisionHistory = {
  readonly version: 1
  readonly projectId: string
  readonly total: number
  readonly nextOffset: number | null
  readonly items: readonly GalleryRevisionHistoryItem[]
}

export type GalleryAsset = {
  readonly series?: { readonly status: string; readonly sourceAssetId: string | null; readonly sourceUpdated: boolean; readonly missingImage?: 'source' | 'local' | null }
  readonly assetId: string
  readonly assetName: string
  readonly assetType: GalleryAssetType
  readonly storageAssetId: string
  readonly storageAssetType: GalleryAssetType
  readonly binding: GalleryVersion["binding"]
  readonly currentImageId: string
  readonly pendingReviewCount: number
  readonly versionCount: number
  readonly versionGeneration: string | null
  readonly derivationMembers: readonly GalleryVersion[]
  readonly versions: readonly GalleryVersion[]
}

export type GalleryMissingAsset = {
  readonly assetId: string
  readonly assetName: string
  readonly assetType: GalleryAssetType
  readonly missingImage: 'source' | 'local'
}

export type GalleryState = {
  readonly missingAssets?: readonly GalleryMissingAsset[]
  readonly version: 1
  readonly projectId: string
  readonly assets: readonly GalleryAsset[]
}

export type GalleryImageGroupVersion = {
  readonly imageId: string
  readonly groupId: string
  readonly assetId: string
  readonly parentImageId: string | null
  readonly sourceImageId?: string
  readonly createdAt: string
  readonly reviewStatus: GalleryReviewStatus
}

export type GalleryImageGroupSummary = {
  readonly groupId: string
  readonly groupType: "primary" | "derived"
  readonly purpose: string
  readonly assetId: string
  readonly assetName: string
  readonly assetType: GalleryAssetType
  readonly currentVersionId: string
  readonly currentVersion: GalleryImageGroupVersion
  readonly versionCount: number
  readonly historyVersionCount: number
}

export type GalleryImageGroupList = {
  readonly version: 1 | 2
  readonly projectId: string
  readonly assetId: string
  readonly groups: readonly GalleryImageGroupSummary[]
}

export type GalleryImageGroupDetail = Omit<
  GalleryImageGroupSummary,
  "versionCount" | "historyVersionCount"
> & {
  readonly version: 1 | 2
  readonly projectId: string
  readonly historyVersions: readonly GalleryImageGroupVersion[]
}

export type GalleryImageGroupCurrentVersion = {
  readonly version: 1 | 2
  readonly projectId: string
  readonly groupId: string
  readonly purpose: string
  readonly currentVersionId: string
  readonly currentVersion: GalleryImageGroupVersion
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

export type GalleryDerivedGroupRevisionReceipt = {
  readonly version: 2
  readonly projectId: string
  readonly batchId: string
  readonly status: "queued"
  readonly imageIds: readonly string[]
  readonly concurrency: number
  readonly groupId: string
  readonly purpose: string
  readonly sourceImageId: string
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
  readonly acceptedSourceAssetTypes: readonly GalleryAssetType[]
  readonly sourcePurpose: string
  readonly outputPurpose: string
  readonly description: string
  readonly instruction?: string
  readonly aspectRatio?: string
}

export type GalleryImportTarget = {
  readonly assetKey: string
  readonly assetType: Exclude<GalleryAssetType, "external">
  readonly assetId: string
  readonly assetName: string
  readonly hasGalleryImage: boolean
}

export type GalleryImportTargets = {
  readonly version: 1
  readonly catalogStatus: "none" | "available" | "invalid"
  readonly catalogSource: "current-formal-assets" | null
  readonly message: string | null
  readonly targets: readonly GalleryImportTarget[]
  readonly page: GalleryPage["page"]
  readonly importPolicy: {
    readonly galleryEmpty: boolean
    readonly allowExternal: boolean
    readonly allowBound: boolean
    readonly defaultMode: "external" | "bound"
  }
}

export type GalleryTrashEntry = {
  readonly deletionId: string
  readonly scope: "single" | "branch" | "asset"
  readonly imageIds: readonly string[]
  readonly previewImageId: string | null
  readonly assetId: string
  readonly assetName: string
  readonly assetType: GalleryAssetType
  readonly originKinds: readonly GalleryOriginKind[]
  readonly versionCount: number
  readonly descendantCount: number
  readonly deletedAt: string
  readonly purgeAt: string
  readonly canRestore: boolean
  readonly versions: readonly {
    readonly imageId: string
    readonly versionId: string
    readonly assetKey: string
    readonly groupId: string
    readonly purpose: string
    readonly parentImageId: string | null
    readonly sourceImageId: string | null
    readonly wasCurrent: boolean
  }[]
}

export type GalleryTrashState = {
  readonly version: 1
  readonly projectId: string
  readonly entries: readonly GalleryTrashEntry[]
}

export type GalleryDerivationReceipt = {
  readonly version: 2 | 3
  readonly projectId: string
  readonly batchId: string
  readonly status: "queued"
  readonly imageIds: readonly string[]
  readonly preset: GalleryDerivationPreset | null
  readonly sourceImageIds: readonly string[]
  readonly targets: readonly {
    readonly sourceImageId: string
    readonly imageId: string
    readonly groupId: string
    readonly purpose: string
  }[]
}

export type GalleryCurrentReceipt = {
  readonly version: 1
  readonly projectId: string
  readonly assetId: string
  readonly imageId: string
  readonly currentImageId: string
}

export type GalleryPage = {
  readonly missingAssets?: readonly GalleryMissingAsset[]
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

export type GalleryRuntimeStatus =
  | "queued"
  | "awaiting_capacity"
  | "turn_starting"
  | "worker_active"
  | "recovering_output"
  | "retry_wait"
  | "environment_blocked"
  | "integrity_blocked"
  | "completed"
  | "completed_with_failures"
  | "cancelled"
  | "unknown"

export type GalleryRevisionBatchStatus = {
  readonly version: 3
  readonly projectId: string
  readonly batchId: string
  readonly kind: "revision" | "prompt_redraw" | "derivation"
  readonly lane: "gallery-revision" | "gallery-derivation"
  readonly status:
    | "queued" | "preparing" | "waiting_idle" | "dispatched" | "active" | "review" | "failed"
    | GalleryRuntimeStatus
  readonly reportedStatus: string | null
  readonly runtimeStatus: GalleryRuntimeStatus
  readonly reason:
    | "queued"
    | "prompt_preparing"
    | "project_task_active"
    | "pipeline_locked"
    | "earlier_batch_pending"
    | "dispatch_backoff"
    | "dispatch_in_flight"
    | "controller_accepting"
    | "controller_active"
    | "manual_handoff"
    | "worker_active"
    | "worker_recovery_required"
    | "pending_review"
    | "terminal_failed"
    | "dispatch_retry_exhausted"
    | "unknown"
  readonly message: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly nextRetryAt: string | null
  readonly dispatchAttempts: number
  readonly dispatchAttemptId: string | null
  readonly dispatchState: "queued" | "dispatch_in_flight" | "controller_accepting" | "controller_active" | "worker_active" | "recovering_output" | "dispatch_backoff" | "blocked" | "review" | "failed"
  readonly recovery: {
    readonly state:
      | "idle" | "pending" | "recovering" | "retry_wait" | "recovered" | "retry_queued"
      | "blocked" | "environment_blocked" | "integrity_blocked"
      | "project_integrity_blocked" | "no_trusted_image"
    readonly reportedState: string | null
    readonly detected: number
    readonly recovered: number
    readonly retryQueued: number
    readonly blocked: number
    readonly attempt: number
    readonly startedAt: string | null
    readonly nextRetryAt: string | null
    readonly message: string
  }
  readonly projectIntegrityBlocked: boolean
  readonly canDispatch: boolean
  readonly canRedispatch: boolean
  readonly canRetryPreparation: boolean
  readonly preparationFailed: number
  readonly concurrency: {
    readonly configured: number
    readonly effective: number
  }
  readonly capacity: null | {
    readonly laneLimit: number
    readonly effective: number
    readonly active: number
    readonly available: number
    readonly accountEffective: number | null
    readonly cooldownUntil: string | null
  }
  readonly queuePosition: number | null
  readonly availableActions: readonly ("cancel" | "recheck" | "discard_requeue" | "discard")[]
  readonly pending: number
  readonly active: number
  readonly completed: number
  readonly failed: number
  readonly total: number
}

export type GalleryRevisionBatchList = {
  readonly version: 3
  readonly projectId: string
  readonly batches: readonly GalleryRevisionBatchStatus[]
}

export type GalleryOperationPolicy = {
  readonly version: 1
  readonly projectId: string | null
  readonly available: boolean
  readonly generation: {
    readonly phase: string
    readonly known: boolean
    readonly projectIntegrityBlocked: boolean
    readonly secondsRemaining: number | null
    readonly pendingRebuild: boolean
  }
  readonly projectIntegrityBlocked: boolean
  readonly referenceIndexComplete: boolean
  readonly protectedImageIds: readonly string[]
  readonly protectedAssetKeys: readonly string[]
  readonly blockedImageIds: readonly string[]
  readonly blockedAssetKeys: readonly string[]
  readonly message: string
}


export type GalleryAdapterLike = {
  listRevisionHistory(input: { projectId: string; types?: readonly GalleryAssetType[]; query?: string; offset?: number; limit?: number }): Promise<GalleryRevisionHistory>
  listStyles(input: { projectId: string }): Promise<{ version: 1; projectId: string; styles: readonly GalleryStyle[] }>
  imageUrl(input: { projectId: string; imageId: string }): string
  thumbnailUrl(input: { projectId: string; imageId: string }): string
  trashImageUrl(input: { projectId: string; deletionId: string; imageId: string }): string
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
  listImageGroups(input: {
    projectId: string
    assetId: string
  }): Promise<GalleryImageGroupList>
  getImageGroup(input: {
    projectId: string
    groupId: string
  }): Promise<GalleryImageGroupDetail>
  getImageGroupCurrentVersion(input: {
    projectId: string
    groupId: string
  }): Promise<GalleryImageGroupCurrentVersion>
  getImageDetail(input: { projectId: string; imageId: string }): Promise<GalleryImageDetail>
  listImportTargets(input: {
    projectId: string
    query?: string
    assetType?: Exclude<GalleryAssetType, "external"> | null
    limit?: number
    offset?: number
  }): Promise<GalleryImportTargets>
  importGalleryImage(input: {
    projectId: string
    file: File
    importId: string
    mode: "external" | "bound"
    targetAssetType?: Exclude<GalleryAssetType, "external">
    targetAssetId?: string
  }): Promise<unknown>
  bindExternalAsset(input: {
    projectId: string
    externalAssetId: string
    targetAssetType: Exclude<GalleryAssetType, "external">
    targetAssetId: string
  }): Promise<unknown>
  unbindExternalAsset(input: { projectId: string; externalAssetId: string }): Promise<unknown>
  deleteGalleryImages(input: {
    projectId: string
    imageId: string
    scope: "single" | "branch" | "asset"
  }): Promise<unknown>
  listTrash(input: { projectId: string }): Promise<GalleryTrashState>
  restoreTrash(input: { projectId: string; deletionId: string }): Promise<unknown>
  permanentlyDeleteTrash(input: { projectId: string; deletionId: string }): Promise<unknown>
  listDerivationPresets(input: {
    projectId: string
  }): Promise<{ version: 1; presets: readonly GalleryDerivationPreset[] }>
  createDerivation(input: {
    projectId: string
    imageIds: string[]
    presetId: string | null
    instruction?: string
    parameters?: { aspectRatio: string }
    target?: { kind: "existing"; galleryStyleId: string; identityInstruction: string } | { kind: "free"; name: string; description: string; identityInstruction: string }
    requestId: string
  }): Promise<GalleryDerivationReceipt>
  createDerivationBatch(input: {
    projectId: string; items: readonly import("./gallery-derivation-types").DerivationDemand[]
    instruction?: string; parameters?: { aspectRatio: string }; presetId: string | null; requestId: string
  }): Promise<import("./gallery-derivation-types").DerivationBatch>
  listDerivationBatches(input: { projectId: string }): Promise<{ version: 1; projectId: string; batches: readonly import("./gallery-derivation-types").DerivationBatch[] }>
  controlDerivationBatch(input: { projectId: string; batchId: string; action: import("./gallery-derivation-types").DerivationControl }): Promise<import("./gallery-derivation-types").DerivationBatch>
  setCurrent(input: {
    projectId: string
    imageId: string
    requestId: string
  }): Promise<GalleryCurrentReceipt>
  createRevision(input: {
    projectId: string
    imageIds: string[]
    instruction: string
    mode?: "image_edit" | "prompt_redraw"
    referenceIds?: string[]
    requestId: string
  }): Promise<GalleryRevisionReceipt>
  createDerivedGroupRevision(input: {
    projectId: string
    groupId: string
    imageId: string
    instruction: string
    requestId: string
  }): Promise<GalleryDerivedGroupRevisionReceipt>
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
  retryRevisionPreparation(input: {
    projectId: string
    batchId: string
  }): Promise<{ version: 1; projectId: string; batchId: string; restarted: number }>
}

export type GalleryNotify = (message: string, tone?: GalleryTone) => void

export const currentVersionOf = (asset: GalleryAsset) =>
  asset.versions.find((version) => version.imageId === asset.currentImageId) ?? asset.versions[0]!
