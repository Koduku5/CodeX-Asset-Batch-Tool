export const ASSETS = [
  { id: "character", label: "角色", countKey: "characters" },
  { id: "creature", label: "生物", countKey: "creatures" },
  { id: "crowd", label: "群演", countKey: "crowds" },
  { id: "scene", label: "场景", countKey: "scenes" },
  { id: "prop", label: "道具", countKey: "props" },
] as const

export const SHEETS = ["角色", "生物", "群演", "场景", "道具"] as const

export const STYLES = [
  { id: "anime", label: "二次元" },
  { id: "cg", label: "CG" },
  { id: "live-action", label: "真人" },
] as const

export const REFERENCE_MODES = [
  { id: "none", label: "不使用参考图" },
  { id: "style", label: "风格参考" },
  { id: "visual-consistency", label: "视觉一致" },
  { id: "custom", label: "自定义" },
] as const

const labelFor = (items: readonly { id: string; label: string }[], id: string) =>
  items.find((item) => item.id === id)?.label ?? id

export const assetLabel = (id: string) => labelFor(ASSETS, id)
export const styleLabel = (id: string) => labelFor(STYLES, id)
export const referenceLabel = (id: string) => labelFor(REFERENCE_MODES, id)
