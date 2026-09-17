import type { CurrentBatchPresentation } from "@/features/workbench/workbench-command-center-types"
import type { JsonRecord, ToastState } from "@/features/workbench/workbench-types"
import type { ProductionWorkbenchMonitorData } from "./production-workbench-types"

export const CATEGORY_LABELS: Record<string, string> = {
  characters: "角色",
  extras: "群演",
  scenes: "场景",
  props: "道具",
  creatures: "生物",
  narrative: "剧情事件",
}

export const CONFLICT_LABELS: Record<string, string> = {
  identity: "身份",
  visual_form: "视觉形态",
  name: "名称",
  category: "类别",
  production_qualification: "制作资格",
  narrative: "剧情资料",
}

export type Notify = (message: string, tone?: ToastState["tone"]) => void
export type ReviewCommand = JsonRecord & { type: string }

export type ScreenplayPipelineTaskControl = {
  running: boolean
  busy: boolean
  canCancel: boolean
  canContinue: boolean
  canPause: boolean
  canRecover: boolean
  canStart: boolean
  intent: "start" | "resume" | "recover" | "restart"
}

export type ScreenplayPipelineHandle = {
  refreshStatus: () => Promise<void>
  activateStage: (stageId: string) => Promise<void>
  cancel: () => Promise<void>
  pause: () => Promise<void>
  startOrContinue: () => Promise<void>
}

export type ScreenplayPipelinePanelProps = {
  projectId: string | null
  productionWorkbench?: ProductionWorkbenchMonitorData | null
  screenplayAvailable: boolean
  stages?: JsonRecord[]
  notify: Notify
  onProjectRefresh: () => Promise<void>
  onOpenProductionWorkbench?: () => void
  onTaskControlChange?: (control: ScreenplayPipelineTaskControl | null) => void
  onProgressChange?: (progress: CurrentBatchPresentation | null) => void
  headless?: boolean
}

export const records = (value: unknown): JsonRecord[] => Array.isArray(value)
  ? value.filter((item): item is JsonRecord => Boolean(item) && typeof item === "object" && !Array.isArray(item))
  : []

export const record = (value: unknown): JsonRecord | null => (
  value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null
)

export const operationId = (action: string) => `${action}-${crypto.randomUUID()}`

export const revisionReference = (review: JsonRecord | null) => {
  const draft = record(review?.draft)
  return record(draft?.reference)
}

export const reviewAssets = (review: JsonRecord | null) => records(record(review?.draft)?.assets)
export const reviewCases = (review: JsonRecord | null) => records(review?.unresolvedCases)

export const allEpisodesCommitted = (status: JsonRecord | null) => {
  const episodes = records(status?.episodes)
  const directory = record(status?.assetDirectory)
  return episodes.length > 0 && directory?.committedEpisodes === episodes.length
}

export const candidateIndex = (review: JsonRecord | null) => new Map(
  [...records(review?.candidates), ...reviewCases(review).flatMap((item) => records(item.candidates))].map((candidate) => [
    String(candidate.candidateId),
    candidate,
  ]),
)
