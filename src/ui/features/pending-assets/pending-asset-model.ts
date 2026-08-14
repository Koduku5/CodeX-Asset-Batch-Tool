export type JsonRecord = Record<string, any>
export type Decision = "independent" | "merge" | "new_form" | "exclude" | ""

export const CATEGORY_LABELS: Record<string, string> = {
  characters: "角色",
  creatures: "生物",
  extras: "群演",
  scenes: "场景",
  props: "道具",
}

export const SUBJECT_CATEGORIES = new Set(["characters", "creatures", "extras"])

export const cloneRecord = (value: JsonRecord | null | undefined) => value
  ? JSON.parse(JSON.stringify(value)) as JsonRecord
  : null

export const editableRecord = (value: JsonRecord | null | undefined) => {
  const record = cloneRecord(value)
  if (!record) return null
  delete record.assetId
  record.productionNotes = null
  record.inferenceBasis = null
  return record
}

const normalizeIdentity = (value: unknown) => String(value ?? "")
  .replace(/\s+/gu, "")
  .toLocaleLowerCase()

export const independentRecord = (item: JsonRecord, targets: JsonRecord[]) => {
  const record = editableRecord(item.draftAsset)
  if (!record) return null
  const occupied = new Set(targets.flatMap((target) => {
    const targetRecord = target.record ?? {}
    return [targetRecord.assetName, ...(Array.isArray(targetRecord.aliases) ? targetRecord.aliases : [])]
      .map(normalizeIdentity)
      .filter(Boolean)
  }))
  record.aliases = (Array.isArray(record.aliases) ? record.aliases : [])
    .filter((alias: string) => !occupied.has(normalizeIdentity(alias)))
  return record
}

export const targetKey = (target: JsonRecord | null | undefined) => {
  if (target?.targetKind === "asset" && target.assetId) return `asset:${target.assetId}`
  if (target?.targetKind === "pending" && target.pendingId) return `pending:${target.pendingId}`
  return ""
}

export const targetDisplayId = (target: JsonRecord | null | undefined) => target?.targetKind === "asset"
  ? String(target.assetId ?? "")
  : String(target?.pendingId ?? "")

export const targetKindLabel = (target: JsonRecord | null | undefined) => target?.targetKind === "asset"
  ? "正式资产"
  : "待应用资产"

export const decisionResolution = (item: JsonRecord, decision: Decision, target?: JsonRecord | null) => {
  if (decision === "independent") return `人工选择全新实体：${item.candidate}`
  const targetName = target?.assetName || targetDisplayId(target) || "未知目标"
  if (decision === "merge") return `人工选择复用已有形态：${item.candidate} -> ${targetName}`
  if (decision === "new_form") return `人工选择同实体新形态：${item.candidate} -> ${targetName}`
  return `人工选择排除：${item.candidate}`
}

export const safeMessage = (error: unknown, fallback: string) => {
  const message = String((error as JsonRecord)?.message ?? "").trim()
  return message || fallback
}

export const compatibleTargets = (item: JsonRecord | null, targets: JsonRecord[]) => {
  if (!item) return []
  const category = String(item.proposedCategory ?? "")
  return targets.filter((target) => {
    if (target?.targetKind !== "asset" && target?.targetKind !== "pending") return false
    if (target.targetKind === "pending" && target.pendingId === item.pendingId) return false
    return SUBJECT_CATEGORIES.has(category)
      ? SUBJECT_CATEGORIES.has(String(target.category))
      : target.category === category
  })
}
