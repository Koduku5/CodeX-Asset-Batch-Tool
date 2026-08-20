import type { JsonRecord } from "@/lib/app-types"

export type { JsonRecord, Notify, ToastState, ToastTone } from "@/lib/app-types"

export type ProjectCard = {
  projectId: string
  displayName: string
  availability: string
  storageMode: string
  statusSummary: JsonRecord
}
