import type { GalleryRevisionBatchStatus, GalleryRevisionBatchList } from "./gallery-batch-types"
export type { GalleryRuntimeStatus, GalleryRevisionBatchStatus, GalleryRevisionBatchList } from "./gallery-batch-types"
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
  readonly version: 2
  readonly projectId: string
  readonly generation: string
  readonly items: readonly GalleryRevisionHistoryItem[]
  readonly page: GalleryPage["page"]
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

export type GalleryImageGroupVersion = GalleryVersion & {
  readonly groupId: string
  readonly assetId: string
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
  readonly version: 1 | 2 | 3
  readonly projectId: string
  readonly assetId: string
  readonly groups: readonly GalleryImageGroupSummary[]
}

export type GalleryImageGroupDetail = Omit<
  GalleryImageGroupSummary,
  "versionCount" | "historyVersionCount"
> & {
  readonly version: 1 | 2 | 3
  readonly projectId: string
  readonly historyVersions: readonly GalleryImageGroupVersion[]
}

export type GalleryImageGroupCurrentVersion = {
  readonly version: 1 | 2 | 3
  readonly projectId: string
  readonly groupId: string
  readonly purpose: string
  readonly currentVersionId: string
  readonly currentVersion: GalleryImageGroupVersion
}

export type GalleryImageGroupHistoryPage = {
  readonly version: 1
  readonly projectId: string
  readonly groupId: string
  readonly purpose: string
  readonly generation: string
  readonly versions: readonly GalleryImageGroupVersion[]
  readonly page: GalleryPage["page"]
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
  readonly version: 2
  readonly projectId: string
  readonly generation: string
  readonly sourceFingerprint: string | null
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

export type GalleryBrowseItem = {
  readonly galleryStyleId: string
  readonly entityId: string
  readonly entity: GalleryStyle["entity"]
  readonly name: string
  readonly assetType: GalleryAssetType
  readonly assetId: string | null
  readonly imageAssetId: string
  readonly currentImageId: string | null
  readonly coverImageId: string | null
  readonly versionCount: number
  readonly pendingReviewCount: number
  readonly entityStyleCount: number | null
  readonly source: {
    readonly creationProjectId: string | null
    readonly creationSeasonNumber: number | null
    readonly firstFormalProjectId: string | null
    readonly firstFormalSeasonNumber: number | null
    readonly firstFormalAssetId: string | null
    readonly firstFormalAssetType: GalleryAssetType | null
    readonly currentProjectId: string | null
    readonly currentSeasonNumber: number | null
  }
  readonly sortKey: string
  readonly searchText: string
}

export type GalleryBrowseStyle = GalleryStyle & {
  readonly imageAssetId: string
}

export type GalleryBrowsePage = {
  readonly version: 1
  readonly projectId: string
  readonly projectMode: "ordinary" | "season"
  readonly generation: string
  readonly sync: GalleryBrowseSync
  readonly items: readonly GalleryBrowseItem[]
  readonly page: {
    readonly offset: number
    readonly limit: number
    readonly total: number
    readonly nextOffset: number | null
  }
}

export type GalleryBrowseMaintenanceStatus = {
  readonly version: 1
  readonly projectId: string
  readonly state: "idle" | "pending" | "running" | "ready" | "failed"
  readonly phase: "idle" | "queued" | "recovering" | "calibrating" | "publishing" | "ready" | "failed"
  readonly processed: number
  readonly total: number
  readonly startedAt: string | null
  readonly updatedAt: string
  readonly completedAt: string | null
  readonly error: { readonly code: string; readonly message: string } | null
}

export type GalleryBrowseSync =
  | { readonly status: "ready"; readonly updatedAt: string }
  | {
      readonly status: "syncing" | "failed"
      readonly updatedAt: string
      readonly phase: GalleryBrowseMaintenanceStatus["phase"]
      readonly processed: number
      readonly total: number
      readonly error: GalleryBrowseMaintenanceStatus["error"]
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
  listRevisionHistory(input: { projectId: string; types?: readonly GalleryAssetType[]; query?: string; offset?: number; limit?: number; expectedGeneration?: string | null; signal?: AbortSignal }): Promise<GalleryRevisionHistory>
  listStyles(input: { projectId: string; signal?: AbortSignal }): Promise<{ version: 1; projectId: string; styles: readonly GalleryStyle[] }>
  listBrowsePage(input: {
    projectId: string
    types: GalleryAssetType[]
    query: string
    limit: number
    offset: number
    view?: "styles" | "entities"
    entityId?: string | null
    expectedGeneration?: string | null
    interactionId?: string
    signal?: AbortSignal
  }): Promise<GalleryBrowsePage>
  rebuildBrowseProjection(input: {
    projectId: string
    interactionId?: string
  }): Promise<{ version: 1; projectId: string; generation: string; itemCount: number }>
  getBrowseMaintenanceStatus?(input: {
    projectId: string
    signal?: AbortSignal
  }): Promise<GalleryBrowseMaintenanceStatus>
  imageUrl(input: { projectId: string; imageId: string }): string
  thumbnailUrl(input: { projectId: string; imageId: string }): string
  previewUrl(input: { projectId: string; imageId: string }): string
  trashImageUrl(input: { projectId: string; deletionId: string; imageId: string }): string
  getState(input: { projectId: string; signal?: AbortSignal }): Promise<GalleryState>
  listPage(input: {
    projectId: string
    types: GalleryAssetType[]
    query: string
    limit: number
    offset: number
    refresh?: boolean
    expectedGeneration?: string | null
    signal?: AbortSignal
  }): Promise<GalleryPage>
  listVersions(input: {
    projectId: string
    assetId: string
    limit: number
    offset: number
    expectedGeneration?: string | null
    signal?: AbortSignal
  }): Promise<GalleryVersionPage>
  listImageGroups(input: {
    projectId: string
    assetId: string
    signal?: AbortSignal
  }): Promise<GalleryImageGroupList>
  getImageGroup(input: {
    projectId: string
    groupId: string
    signal?: AbortSignal
  }): Promise<GalleryImageGroupDetail>
  getImageGroupCurrentVersion(input: {
    projectId: string
    groupId: string
    signal?: AbortSignal
  }): Promise<GalleryImageGroupCurrentVersion>
  listImageGroupHistory(input: {
    projectId: string
    groupId: string
    limit?: number
    offset?: number
    expectedGeneration?: string | null
    signal?: AbortSignal
  }): Promise<GalleryImageGroupHistoryPage>
  getImageDetail(input: { projectId: string; imageId: string; signal?: AbortSignal }): Promise<GalleryImageDetail>
  listImportTargets(input: {
    projectId: string
    query?: string
    assetType?: Exclude<GalleryAssetType, "external"> | null
    limit?: number
    offset?: number
    expectedGeneration?: string | null
    signal?: AbortSignal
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
  listTrash(input: { projectId: string; signal?: AbortSignal }): Promise<GalleryTrashState>
  restoreTrash(input: { projectId: string; deletionId: string }): Promise<unknown>
  permanentlyDeleteTrash(input: { projectId: string; deletionId: string }): Promise<unknown>
  listDerivationPresets(input: {
    projectId: string
    signal?: AbortSignal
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
  listDerivationBatches(input: { projectId: string; signal?: AbortSignal }): Promise<{ version: 1; projectId: string; batches: readonly import("./gallery-derivation-types").DerivationBatch[] }>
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
  listRevisionBatches(input: { projectId: string; signal?: AbortSignal }): Promise<GalleryRevisionBatchList>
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
