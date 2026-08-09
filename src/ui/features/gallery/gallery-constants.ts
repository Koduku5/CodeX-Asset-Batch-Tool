import { ASSETS } from "@/features/workbench/workbench-constants"

import type {
  GalleryAssetType,
  GalleryBackend,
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

export const GALLERY_PROMPT_SOURCE_LABELS: Record<GalleryPromptSource, string> = {
  exact: "实际使用提示词",
  reconstructed: "重建提示词",
  unavailable: "无可用提示词",
}

export const GALLERY_REVIEW_LABELS: Record<GalleryReviewStatus, string> = {
  current: "当前版本",
  pending: "待审核",
  history: "历史版本",
}
