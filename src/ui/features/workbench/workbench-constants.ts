import {
  ASSETS as SHARED_ASSETS,
  REFERENCE_MODES as SHARED_REFERENCE_MODES,
  SHEETS as SHARED_SHEETS,
  STYLES as SHARED_STYLES,
} from "@/lib/asset-catalog"
import {
  PIPELINE_STAGE_DESCRIPTORS,
  PIPELINE_STAGE_ID_BY_TASK_ACTION,
} from "@/../shared/pipeline-stage-descriptors.mjs"

// Compatibility facade while feature callers migrate to the shared catalog.
export const STYLES = SHARED_STYLES
export const ASSETS = SHARED_ASSETS
export const SHEETS = SHARED_SHEETS
export const REFERENCE_MODES = SHARED_REFERENCE_MODES

export const OPERATION_LABELS: Record<string, string> = {
  append: "追加到字段末尾",
  prepend: "添加到字段开头",
  set: "替换字段内容",
  replaceWith: "切换基础路由",
}

export const PHASE_LABELS: Record<string, string> = {
  ...Object.fromEntries(PIPELINE_STAGE_DESCRIPTORS.map(({ id, label }) => [id, label])),
  "waiting-generation": "等待出图配置",
  complete: "全部完成",
}

export const CURRENT_STAGE_LABELS: Record<string, string> = {
  ...Object.fromEntries(PIPELINE_STAGE_DESCRIPTORS.map(({ id, label }) => [id, `${label}中`])),
  "waiting-generation": "等待资产生成",
  complete: "流水线已完成",
}

export const TASK_STAGE_BY_ACTION: Record<string, string> = PIPELINE_STAGE_ID_BY_TASK_ACTION

export const STATE_LABELS: Record<string, string> = {
  active: "运行中",
  complete: "已完成",
  waiting: "等待",
  warning: "需处理",
  idle: "未开始",
  stale: "待刷新",
  error: "不可用",
  skipped: "已跳过（外部资产表）",
  registered: "已注册",
}

export const TASK_STATUS_LABELS: Record<string, string> = {
  queued: "排队中",
  running: "运行中",
  pausing: "正在暂停",
  succeeded: "已完成",
  waiting_for_review: "等待人工审核",
  failed: "执行失败",
  paused: "已暂停",
}

export const ACTIVE_TASK_STATUSES = new Set(["queued", "running", "pausing"])

export const CODEX_MODEL_OPTIONS = [
  { value: "gpt-6-astra", label: "GPT-6 Astra" },
  { value: "gpt-5.6-sol", label: "GPT-5.6 Sol" },
  { value: "gpt-5.6-terra", label: "GPT-5.6 Terra" },
] as const

export const CODEX_REASONING_OPTIONS = [
  { value: "minimal", label: "最低 · minimal" },
  { value: "low", label: "低 · low" },
  { value: "medium", label: "中 · medium" },
  { value: "high", label: "高 · high" },
  { value: "xhigh", label: "极高 · xhigh" },
] as const

export const CODEX_CONCURRENCY_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const
