export type WorkbenchDestination = "monitor" | "prompt" | "gallery" | "trash"

export type CurrentBatchPresentation = {
  source?: "generation" | "screenplay-analysis" | "screenplay-production"
  phase:
    | "idle"
    | "preparing"
    | "classifying"
    | "queue-ready"
    | "dispatching"
    | "generating"
    | "recovering"
    | "pausing"
    | "paused"
    | "attention-required"
    | "completed"
    | "cancelled"
  label: string
  message: string
  completed: number
  failed: number
  statusLabel?: string
  progress:
    | { mode: "determinate"; done: number; total: number; percent: number }
    | { mode: "indeterminate" }
    | { mode: "none" }
  state: "idle" | "running" | "paused" | "failed" | "complete" | "cancelled"
}
