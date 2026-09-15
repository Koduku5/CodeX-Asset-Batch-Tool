export type Evidence = { text: string; location?: string; episodeIndex?: number; sceneIndex?: number; sourceSpan?: { startByte: number; endByte: number } }
export type PersonIdentityFact = { statement: string; qualification: string; evidence: Evidence[] }
export type PersonRelationshipFact = { targetName: string; targetEntityId: string | null; relation: string; qualification: string; evidence: Evidence[] }
export type ScriptEvidencePurposes = { visualDescription?: string; scriptSettingEvidence?: Evidence[]; identityFacts?: PersonIdentityFact[]; relationships?: PersonRelationshipFact[] }
export type ProductionIdentity = { decision: "new" | "reuse" | "pending"; entityId: string; identityCandidateId: string; visualId: string; visualVersion: number; referenceVisualId?: string; referenceVisualVersion?: number }
export type ProductionImportance = { level: string | null; status: string; reason: string; focus: string; stale: boolean }
export type ReviewCandidate = ScriptEvidencePurposes & { candidateId: string; assetName: string; category: string; scriptSetting: string; occurrences: Evidence[]; scriptEvidence: Evidence[] }
export type ProductionWorkbenchAsset = ScriptEvidencePurposes & {
  key: string; entityId: string; entityName: string; assetId: string | null; draftAssetId: string | null
  assetName: string; category: string; sourceOrder: number; isReuse: boolean
  scriptSetting: string; roleIdentity?: string; productionNotes: string; occurrences: Evidence[]; scriptEvidence: Evidence[]
  importance: ProductionImportance; importanceEvidence: Evidence[]; evidenceUnavailableReason: string | null
  aliases?: { name: string; evidence: Evidence[] }[]
  candidateIds?: string[]; candidates?: ReviewCandidate[]; identity?: ProductionIdentity | null
  referenceVisualId?: string | null; referenceVisualVersion?: number; referenceUnresolved?: boolean
}
export type ReviewSide = ScriptEvidencePurposes & { observedName?: string | null; aliases?: { name: string; evidence: Evidence[] }[]; identityEvidence?: Evidence[]; identityEvidenceUnavailableReason?: string | null; key: string; candidateIds: string[]; draftAssetId: string | null; entityId: string | null; assetName: string; category: string; scriptSetting: string; occurrences: Evidence[]; scriptEvidence: Evidence[]; importance: ProductionImportance; importanceEvidence: Evidence[]; evidenceUnavailableReason?: string | null }
export type ReviewCase = { caseId: string; draftAssetIds: string[]; conflictTypes: string[]; sides: ReviewSide[]; comparisonUnavailableReason: string | null; reviewRationale?: string | null }
export type ReviewVisual = { visualId: string; visualVersion: number; assetName: string; scriptSetting: string; productionNotes: string; isDefault: boolean }
export type ReviewEntity = { key: string; entityId: string | null; identityCandidateId: string | null; entityName: string; category: string; draftAssetIds: string[]; visuals: ReviewVisual[] }
export type ReviewRevision = { revisionId: string; draftHash: string }
export type ProductionReview = { canEdit: boolean; canInitialize?: boolean; sourceRevision: ReviewRevision | null; canUndo: boolean; cases: ReviewCase[]; entityTargets: ReviewEntity[] }
export type ProductionContentState = "missing" | "generating" | "ready" | "failed" | "stale"
export type ProductionContentStatus = { state: ProductionContentState; canEdit: boolean; error: string | null }
export type ProductionLock = {
  state: "idle" | "publishing" | "failed" | "published"; canLock: boolean; blockedReason: string | null; error: string | null; operationId: string | null
  retryExpectedRevision?: string | null
  result: null | { workbookPath: string; assetCount: number; formalAssetsSha256: string; workbookSha256: string }
}
export type WorkbenchProduction = {
  phase: "review" | "generating" | "editing"; revision: string; canGenerate: boolean; canRetry: boolean
  blockedReason: string | null; progress: { total: number; completed: number; failed: number }; error: string | null
  world: ProductionContentStatus & { text: string; genre: string }
  assetsByKey: Record<string, ProductionContentStatus>
  lock?: ProductionLock
}
export type ProductionWrite = (operation: "generate" | "world" | "asset", payload?: { genre?: string; text?: string; assetKey?: string }) => Promise<boolean>
export type ProductionWorkbenchData = {
  schemaVersion: 1; projectId: string; sourceKind: string; revision: string | null
  assets: ProductionWorkbenchAsset[]; worldOverview: { text: string; revision: unknown } | null; review?: ProductionReview; production?: WorkbenchProduction
}
export type ProductionWorkbenchStatusData = {
  schemaVersion: 1; projectId: string; sourceKind: string; revision: string; assetCount: number
  review: { available: boolean; canInitialize: boolean; canEdit: boolean; unresolvedCount: number; sourceRevision: ReviewRevision | null }
  production: null | {
    phase: "review" | "generating" | "editing"; revision: string
    canGenerate?: boolean; canRetry?: boolean; blockedReason?: string | null
    progress: { total: number; completed: number; failed: number }; error: string | null
    world: { state: ProductionContentState }
    notes: { total: number; ready: number; generating: number; failed: number; stale: number; missing: number }
    lock: null | Omit<ProductionLock, "result"> & { result: null | { assetCount: number; formalAssetsSha256: string; workbookSha256: string } }
  }
  active: boolean; pollAfterMs: 1500 | 5000
}
export type ProductionWorkbenchMonitorData = ProductionWorkbenchData | ProductionWorkbenchStatusData
export type ProductionWorkbenchWorldData = {
  schemaVersion: 1; projectId: string; revision: string | null
  world: WorkbenchProduction["world"] | null
  worldOverview: ProductionWorkbenchData["worldOverview"]
}
export type ProductionReviewEditorData = {
  schemaVersion: 1; projectId: string; revision: string | null
  asset: ProductionWorkbenchAsset; review: ProductionReview
}
export type ProductionLockDelta = {
  schemaVersion: 1; projectId: string; kind: "lock"; operationId: string
  index: ProductionWorkbenchIndexData; world: ProductionWorkbenchWorldData
  lock: ProductionLock; keyMappings: ProductionWorkbenchKeyMapping[]; invalidatedKeys: string[]
}
export type ProductionWorkbenchIndexItem = {
  key: string; assetId: string | null; draftAssetId: string | null; assetName: string
  entityId: string; entityName: string; category: string; sourceOrder: number; isReuse: boolean
  reviewState: "pending" | "ready"; productionState: ProductionContentState | null
}
export type ProductionWorkbenchIndexData = {
  schemaVersion: 1; projectId: string; revision: string; sourceKind: string; assetCount: number
  categoryCounts: Record<string, number>; items: ProductionWorkbenchIndexItem[]
  review: ProductionWorkbenchStatusData["review"] & { canUndo: boolean; cases: Array<{ caseId: string; conflictTypes: string[]; reason: string | null; sideKeys: string[]; draftAssetIds: string[] }> }
  production: ProductionWorkbenchStatusData["production"]
}
export type ProductionWorkbenchWorkspace = {
  key: string; assetId: string | null; draftAssetId: string | null; assetName: string
  entityId: string; entityName: string; category: string; sourceOrder: number; isReuse: boolean
  roleIdentity: string; scriptSetting: string; visualDescription: string; productionNotes: string
  identity: ProductionIdentity | null; referenceVisualId: string | null; referenceVisualVersion: number | null; referenceUnresolved: boolean
  aliases: Array<{ name: string; evidenceCount: number; evidenceGroupKey: string }>
  identityFacts: Array<{ statement: string; qualification: string; evidenceCount: number; evidenceGroupKey: string }>
  relationships: Array<{ targetName: string; targetEntityId: string | null; relation: string; qualification: string; evidenceCount: number; evidenceGroupKey: string }>
  occurrenceCount: number; importance: ProductionImportance
  evidenceCounts: { occurrences: number; scriptSetting: number; script: number; identity: number; relationships: number; importance: number }
  evidenceUnavailableReason: string | null; review: { canEdit: boolean }
  production: null | { revision: string; status: ProductionContentStatus | null }
}
export type ProductionWorkbenchWorkspaceData = { schemaVersion: 1; projectId: string; revision: string; workspace: ProductionWorkbenchWorkspace }
export type ProductionSaveDelta = {
  schemaVersion: 1; projectId: string; kind: "asset" | "world"
  production: Pick<WorkbenchProduction, "phase" | "revision" | "canGenerate" | "canRetry" | "blockedReason" | "progress" | "error" | "lock">
    & Partial<Pick<WorkbenchProduction, "world">>
  workspace?: ProductionWorkbenchWorkspace | null
}
export type ProductionWorkbenchKeyMapping = {
  fromKey: string; toKey: string | null; ambiguous: boolean; toKeys: string[]
}
export type ProductionWorkbenchChangeSet = {
  schemaVersion: 1; projectId: string; operationId: string
  sourceRevision: ReviewRevision; targetRevision: ReviewRevision; dataRevision: string | null
  keyMappings: ProductionWorkbenchKeyMapping[]
  index: {
    revision: string; sourceKind: string; assetCount: number; categoryCounts: Record<string, number>
    review: ProductionWorkbenchIndexData["review"]; production: ProductionWorkbenchStatusData["production"]
    removedKeys: string[]; upserts: ProductionWorkbenchIndexItem[]
  }
  review: { entityTargets: ReviewEntity[] }
  workspaces: { invalidatedKeys: string[]; upserts: ProductionWorkbenchWorkspace[] }
  evidence: { invalidatedAssetKeys: string[] }
}
export type ProductionEvidenceKind = "identity" | "relationships" | "occurrences" | "visual" | "setting" | "importance"
export type ProductionEvidenceGroup = { key: string; label: string; description: string; count: number }
export type ProductionEvidenceItem = {
  locationKey: string; groupKey: string; episodeIndex: number | null; sceneIndex: number | null
  location: string; sourceSpan: { startByte: number; endByte: number } | null; text: string
}
export type ProductionEvidencePage = {
  schemaVersion: 1; projectId: string; assetKey: string; assetName: string; kind: ProductionEvidenceKind
  sourceVersion: string; total: number; groups: ProductionEvidenceGroup[]; items: ProductionEvidenceItem[]; nextCursor: string | null
}
export type ReviewCommand = { type: string; [key: string]: unknown }
export type ReviewMutation = (command: ReviewCommand) => Promise<boolean>
export const categories: Record<string, string> = { characters: "角色", creatures: "生物", extras: "群演", scenes: "场景", props: "道具", external: "未分类" }
export const levels: Record<string, string> = { core: "核心", important: "重要", general: "一般", minor: "次要" }
