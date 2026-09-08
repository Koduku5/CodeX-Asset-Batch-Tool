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

