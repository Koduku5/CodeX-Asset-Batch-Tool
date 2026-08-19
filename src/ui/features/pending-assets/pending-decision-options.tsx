import { GitMerge, Layers3, Split, Trash2 } from "lucide-react"

import { Button } from "@/components/ui/button"
import type { Decision, JsonRecord } from "@/features/pending-assets/pending-asset-model"

export function ReviewDecisionOptions({ options, selected, disabled, onSelect }: {
  options: JsonRecord[]
  selected: string
  disabled: boolean
  onSelect: (optionId: string) => void
}) {
  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <legend className="text-sm font-semibold">选择结论</legend>
      <div className="grid gap-2 md:grid-cols-3">
        {options.map((option) => (
          <Button key={String(option.caseOptionId)}
            variant={selected === option.caseOptionId ? option.caseOptionId === "defer" ? "destructive" : "default" : "outline"}
            className="h-auto min-h-24 items-start justify-start whitespace-normal px-3 py-3 text-left"
            aria-pressed={selected === option.caseOptionId}
            onClick={() => onSelect(String(option.caseOptionId))}>
            <span><span className="block font-semibold">{option.label}</span><span className="mt-1 block text-[10px] leading-relaxed opacity-75">{option.resultPreview}</span></span>
          </Button>
        ))}
      </div>
    </fieldset>
  )
}

export function LegacyDecisionOptions({ decision, disabled, onSelect }: {
  decision: Decision
  disabled: boolean
  onSelect: (decision: Exclude<Decision, "">) => void
}) {
  const rows = [
    ["independent", Split, "全新实体", "按当前候选建立新实体和新资产"],
    ["merge", GitMerge, "复用已有形态", "归入目标并复用同一视觉资产"],
    ["new_form", Layers3, "同实体新形态", "关联目标实体，按当前候选制作新画面"],
    ["exclude", Trash2, "排除", "不建立独立制作资产"],
  ] as const
  return (
    <fieldset className="space-y-3" disabled={disabled}>
      <legend className="text-sm font-semibold">选择处理方式</legend>
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {rows.map(([value, Icon, label, detail]) => (
          <Button key={value} variant={decision === value ? value === "exclude" ? "destructive" : "default" : "outline"}
            className="h-auto min-h-16 justify-start whitespace-normal px-3 py-3 text-left"
            aria-pressed={decision === value} onClick={() => onSelect(value)}>
            <Icon className="size-4" /><span><span className="block font-semibold">{label}</span><span className="mt-0.5 block text-[10px] opacity-75">{detail}</span></span>
          </Button>
        ))}
      </div>
    </fieldset>
  )
}
