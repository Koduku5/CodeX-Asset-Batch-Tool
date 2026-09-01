import * as React from "react"
import { Check, ChevronDown, Layers3 } from "lucide-react"

import { Button } from "@/components/ui/button"
import { ASSETS, REFERENCE_MODES, STYLES } from "@/lib/asset-catalog"
import { cn } from "@/lib/utils"
import type { RouteModule } from "@/features/prompt-studio/presets/prompt-preset-model"

type RouteScope = RouteModule["scope"]
type ScopeGroupId = "styles" | "assets" | "referenceModes"

const GROUPS = [
  { id: "styles", label: "风格", items: STYLES },
  { id: "assets", label: "资产类型", items: ASSETS },
  { id: "referenceModes", label: "参考图方式", items: REFERENCE_MODES },
] as const

const selectionSummary = (items: readonly { id: string; label: string }[], selected: string[]) => {
  const labels = items.filter((item) => selected.includes(item.id)).map((item) => item.label)
  if (!labels.length) return "未选择"
  if (labels.length <= 2) return labels.join(" + ")
  return `${labels[0]} + ${labels[1]} +${labels.length - 2}`
}

export function RouteScopeCascadeSelector({
  className,
  onChange,
  value,
}: {
  className?: string
  onChange: (value: RouteScope) => void
  value: RouteScope
}) {
  const [open, setOpen] = React.useState(false)
  const rootRef = React.useRef<HTMLDivElement>(null)
  const triggerRef = React.useRef<HTMLButtonElement>(null)

  React.useEffect(() => {
    if (!open) return
    const closeFromOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false)
    }
    const closeFromEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener("pointerdown", closeFromOutside, true)
    window.addEventListener("keydown", closeFromEscape, true)
    return () => {
      document.removeEventListener("pointerdown", closeFromOutside, true)
      window.removeEventListener("keydown", closeFromEscape, true)
    }
  }, [open])

  const toggle = (groupId: ScopeGroupId, itemId: string) => {
    const selected = value[groupId]
    const active = selected.includes(itemId)
    if (active && selected.length === 1) return
    onChange({
      ...value,
      [groupId]: active ? selected.filter((id: string) => id !== itemId) : [...selected, itemId],
    })
  }

  const totalSelected = value.styles.length + value.assets.length + value.referenceModes.length

  return (
    <div ref={rootRef} className={cn("relative w-fit max-w-full min-w-0", className)}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={`选择路由适用范围，当前共选择 ${totalSelected} 项`}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="inline-flex h-10 w-fit max-w-full min-w-0 items-center gap-2 rounded-full border border-[var(--command-line)] bg-[var(--command-panel-strong)] px-3 text-left text-[var(--command-text)] outline-none transition-[background-color,border-color] hover:border-[var(--command-line-strong)] hover:bg-[var(--command-panel-muted)] focus-visible:ring-2 focus-visible:ring-ring"
        onClick={() => setOpen((current) => !current)}
      >
        <Layers3 className="size-4 shrink-0 text-primary" />
        <span className="flex min-w-0 items-center gap-3 overflow-hidden">
          {GROUPS.map((group) => (
            <span key={group.id} className="flex min-w-0 items-baseline gap-1">
              <small className="shrink-0 text-[9px] font-medium tracking-[0.08em] text-muted-foreground uppercase">{group.label}</small>
              <strong className="max-w-36 truncate text-xs font-semibold">{selectionSummary(group.items, value[group.id])}</strong>
            </span>
          ))}
        </span>
        <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="路由适用范围多选"
          className="absolute top-[calc(100%+8px)] right-0 z-50 max-h-[min(32rem,calc(100dvh-2rem))] w-[min(38rem,calc(100vw-2rem))] overflow-y-auto rounded-[20px] border border-[var(--command-line)] bg-[var(--command-panel-bg)] text-[var(--command-text)] shadow-overlay"
        >
          <div className="grid grid-cols-1 sm:grid-cols-3">
            {GROUPS.map((group, groupIndex) => (
              <div key={group.id} className={cn("min-w-0 p-3", groupIndex > 0 && "border-t border-[var(--command-line)] sm:border-t-0 sm:border-l")}>
                <div className="flex items-center justify-between gap-2 px-2 pb-2">
                  <p className="text-[11px] font-semibold tracking-[0.14em] text-muted-foreground uppercase">{group.label}</p>
                  <span className="text-[10px] tabular-nums text-muted-foreground">{value[group.id].length} 项</span>
                </div>
                <div role="group" aria-label={group.label} className="space-y-1">
                  {group.items.map((item) => {
                    const selected = value[group.id].includes(item.id)
                    const lastSelected = selected && value[group.id].length === 1
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="checkbox"
                        aria-checked={selected}
                        aria-disabled={lastSelected || undefined}
                        className={cn(
                          "flex min-h-10 w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                          selected && "bg-[var(--command-panel-muted)] text-[var(--command-text)]",
                          lastSelected && "cursor-not-allowed",
                        )}
                        onClick={() => toggle(group.id, item.id)}
                      >
                        <span className="min-w-0 flex-1 truncate">{item.label}</span>
                        {selected && <Check className="size-3.5 shrink-0" />}
                      </button>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between gap-3 border-t border-[var(--command-line)] px-3 py-2">
            <p className="text-[10px] text-muted-foreground">每组至少保留一项；命中任意已选组合时，当前分支都可参与判断。</p>
            <Button size="sm" onClick={() => { setOpen(false); triggerRef.current?.focus() }}>完成</Button>
          </div>
        </div>
      )}
    </div>
  )
}
