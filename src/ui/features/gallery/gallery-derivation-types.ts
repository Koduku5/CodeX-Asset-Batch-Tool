export type DerivationTarget = { kind: "existing"; galleryStyleId: string; identityInstruction: string }
  | { kind: "free"; name: string; description: string; identityInstruction: string }
export type DerivationDemand = {
  source: { imageId: string } | { galleryStyleId: string; productId?: string }
  target?: DerivationTarget
}
export type DerivationControl = "pause" | "resume" | "cancel" | "retry"
export type DerivationBatch = {
  version: 1; projectId: string; batchId: string; createdAt: string; updatedAt: string
  state: "running" | "paused" | "cancelled"
  status: "waiting_reference" | "queued" | "active" | "pausing" | "paused" | "cancelling" | "cancelled" | "completed" | "completed_with_failures"
  total: number; waiting_reference: number; queued: number; active: number; completed: number; failed: number; cancelled: number
  canPause: boolean; canResume: boolean; canCancel: boolean; canRetry: boolean
  items: readonly {
    sourceLabel: string; targetLabel: string; sourceImageId: string | null; imageId: string | null; targetStyleId: string | null
    status: "waiting_reference" | "queued" | "active" | "completed" | "failed" | "cancelled"; message: string
  }[]
  execution: { runtimeStatus: string; message: string; canRedispatch: boolean; recovery: unknown } | null
}
