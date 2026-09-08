import * as React from "react"
import { Check, ChevronDown, ChevronRight, Layers3 } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { ASSETS, REFERENCE_MODES, STYLES, assetLabel, referenceLabel, styleLabel } from "@/lib/asset-catalog"
import { cn } from "@/lib/utils"

export type TemplateCascadeValue = {
  asset: string
  referenceMode: string
  style: string
}

const groups = [
  { id: "style", label: "风格", items: STYLES },
  { id: "asset", label: "类型", items: ASSETS },
  { id: "referenceMode", label: "参考方式", items: REFERENCE_MODES },
] as const

export function TemplateCascadeSelector({
  customFieldCount,
  fieldCount,
  onChange,
  value,
}: {
  customFieldCount: number
  fieldCount: number
  onChange: (value: TemplateCascadeValue) => boolean | void
  value: TemplateCascadeValue
}) {
  const [open, setOpen] = React.useState(false)
  const [draft, setDraft] = React.useState(value)
  const rootRef = React.useRef<HTMLDivElement>(null)
  const triggerRef = React.useRef<HTMLButtonElement>(null)

  React.useEffect(() => {
    if (!open) setDraft(value)
  }, [open, value])

  React.useEffect(() => {
    if (!open) return
    const closeFromOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) setOpen(false)
    }
    const closeFromEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      event.stopImmediatePropagation()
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

  const selectedLabels = [
    styleLabel(value.style),
    assetLabel(value.asset),
    referenceLabel(value.referenceMode),
  ]
  const labels = selectedLabels.join(" - ")

  return (
    <div ref={rootRef} className="relative w-fit max-w-full min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <button
          ref={triggerRef}
          type="button"
          aria-label={`选择基础提示词组合，当前 ${labels}`}
          aria-haspopup="menu"
          aria-expanded={open}
          className="template-action-primary group inline-flex h-12 w-fit max-w-full items-center gap-3 rounded-full border border-[var(--command-line)] bg-[var(--command-panel-strong)] px-4 text-sm font-semibold text-[var(--command-text)] shadow-none outline-none transition-[background-color,border-color] hover:border-[var(--command-line-strong)] hover:bg-[var(--command-panel-muted)] focus-visible:ring-2 focus-visible:ring-ring"
          onClick={() => {
            setDraft(value)
            setOpen((current) => !current)
          }}
        >
          <Layers3 className="size-4 shrink-0 text-primary" />
          <span className="grid min-w-0 grid-cols-[4.5rem_auto_4rem_auto_7rem] items-center gap-2 overflow-hidden" data-template-selection>
            {selectedLabels.map((label, index) => (
              <React.Fragment key={`${index}-${label}`}>
                {index > 0 ? <ChevronRight className="size-3.5 shrink-0 text-muted-foreground/55" aria-hidden="true" /> : null}
                <span className="min-w-0 truncate text-center">{label}</span>
              </React.Fragment>
            ))}
          </span>
          <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform duration-200", open && "rotate-180")} />
        </button>
        <Badge className="template-field-count h-8 shrink-0 rounded-full px-3" variant={value.referenceMode === "none" ? "muted" : "info"}>
          {fieldCount} 字段{customFieldCount ? ` · ${customFieldCount} 自定义` : ""}
        </Badge>
      </div>

      {open && (
        <div
          role="menu"
          aria-label="基础提示词级联选择"
          className="absolute top-[calc(100%+8px)] left-0 z-50 grid w-[min(42rem,calc(100vw-3rem))] grid-cols-3 overflow-hidden rounded-2xl border border-[var(--command-line)] bg-[var(--command-panel-strong)] text-[var(--command-text)] shadow-overlay"
        >
          {groups.map((group, groupIndex) => (
            <div key={group.id} className={cn("min-w-0 p-3", groupIndex > 0 && "border-l border-border/70")}>
              <p className="px-2 pb-2 text-[11px] font-semibold tracking-[0.14em] text-muted-foreground uppercase">{group.label}</p>
              <div role="group" aria-label={group.label} className="space-y-1.5">
                {group.items.map((item) => {
                  const selected = draft[group.id] === item.id
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      data-cascade-group={group.id}
                      className={cn(
                        "flex min-h-10 w-full min-w-0 items-center gap-2 rounded-xl px-3 py-2 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        selected && "bg-[var(--command-panel-muted)] text-[var(--command-text)]",
                      )}
                      onClick={() => {
                        const next = { ...draft, [group.id]: item.id }
                        // Every level is an independently useful template key. Commit the
                        // partial selection immediately so style-only or asset-only changes
                        // refresh the editor without waiting for the reference-mode column.
                        const accepted = onChange(next)
                        if (accepted === false) {
                          setDraft(value)
                          setOpen(false)
                          triggerRef.current?.focus()
                          return
                        }
                        setDraft(next)
                        if (group.id === "referenceMode") {
                          setOpen(false)
                          triggerRef.current?.focus()
                          return
                        }
                        const nextGroup = group.id === "style" ? "asset" : "referenceMode"
                        window.requestAnimationFrame(() => {
                          rootRef.current?.querySelector<HTMLButtonElement>(`[data-cascade-group="${nextGroup}"]`)?.focus()
                        })
                      }}
                    >
                      <span className="truncate">{item.label}</span>
                      {selected ? <Check className="ml-auto size-3.5 shrink-0" /> : <ChevronRight className="ml-auto size-3.5 shrink-0 text-muted-foreground/45" />}
                    </button>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
