import { ASSETS } from "@/lib/asset-catalog"

import type {
  GalleryAssetType,
  GalleryBackend,
  GalleryIntegrityStatus,
  GalleryLineageStatus,
  GalleryOriginKind,
  GalleryPromptSource,
  GalleryReviewStatus,
} from "@/features/gallery/gallery-types"

const assetLabel = (id: (typeof ASSETS)[number]["id"]) =>
  ASSETS.find((asset) => asset.id === id)?.label ?? id

export const GALLERY_ASSET_TYPES: readonly { value: GalleryAssetType; label: string }[] = [
  { value: "characters", label: assetLabel("character") },
  { value: "creatures", label: assetLabel("creature") },
  { value: "extras", label: assetLabel("crowd") },
  { value: "scenes", label: assetLabel("scene") },
  { value: "props", label: assetLabel("prop") },
  { value: "external", label: "外部资产" },
]

export const ALL_GALLERY_ASSET_TYPES = GALLERY_ASSET_TYPES.map(({ value }) => value)

export const GALLERY_ASSET_LABELS = Object.fromEntries(
  GALLERY_ASSET_TYPES.map(({ value, label }) => [value, label]),
) as Record<GalleryAssetType, string>

export const GALLERY_BACKEND_LABELS: Record<GalleryBackend, string> = {
  builtin: "Codex ImageGen",
  api: "Infinite Canvas API",
  imported: "历史导入",
  other: "其他来源",
}

export const GALLERY_ORIGIN_LABELS: Record<GalleryOriginKind, string> = {
  cross_season: "跨季复用",
  generation: "普通出图",
  revision: "图片返修",
  prompt_redraw: "Prompt 重绘",
  derivation: "衍生生成",
  historical_import: "历史扫描导入",
  external_import: "外部导入",
  other: "其他来源",
}

export const GALLERY_PROMPT_SOURCE_LABELS: Record<GalleryPromptSource, string> = {
  exact: "实际使用提示词",
  reconstructed: "重建提示词",
  unavailable: "无可用提示词",
}

export const GALLERY_REVIEW_LABELS: Record<GalleryReviewStatus, string> = {
  current: "当前版本",
  pending: "新版本",
  history: "历史版本",
}

export const GALLERY_INTEGRITY_LABELS: Record<GalleryIntegrityStatus, string> = {
  available: "图片完整",
  missing: "图片缺失",
  corrupt: "图片损坏",
}

export const GALLERY_LINEAGE_LABELS: Record<GalleryLineageStatus, string> = {
  root: "根版本",
  ok: "版本链完整",
  missing_parent: "父版本缺失",
  parent_asset_mismatch: "父版本资产不匹配",
  cycle: "版本链循环",
  ancestor_invalid: "上游版本异常",
}
